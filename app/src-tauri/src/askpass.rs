//! `SSH_ASKPASS` relay.
//!
//! ssh runs this same executable as its askpass program with the prompt as
//! `argv[1]`. In that mode ([`run_client_if_requested`]) the process connects
//! to the running app over loopback, hands over the prompt together with a
//! random token, waits for the user's answer and prints it to stdout.
//!
//! The app side ([`Askpass`]) listens on `127.0.0.1:<random port>`, checks the
//! token, classifies the prompt and asks the UI through a callback; the answer
//! comes back via [`Askpass::answer`].

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, MutexGuard};

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}
use std::time::Duration;

pub const ENV_PORT: &str = "RATATOSK_ASKPASS_PORT";
pub const ENV_TOKEN: &str = "RATATOSK_ASKPASS_TOKEN";
pub const ENV_TARGET: &str = "RATATOSK_ASKPASS_TARGET";
/// Internal: which connection attempt the prompt belongs to.
pub const ENV_SESSION: &str = "RATATOSK_ASKPASS_SESSION";

/// Longest request line the listener accepts.
const MAX_LINE: u64 = 64 * 1024;

#[derive(Debug, Serialize, Deserialize)]
struct RelayRequest {
    token: String,
    target: String,
    session: String,
    prompt: String,
    /// ssh's `SSH_ASKPASS_PROMPT` hint ("confirm", "none" or empty).
    #[serde(default)]
    hint: String,
}

#[derive(Debug, Serialize, Deserialize)]
struct RelayReply {
    answer: Option<String>,
}

// ───────────────────────── client (askpass mode) ─────────────────────────

/// If ssh started us as its askpass program, answer the prompt and exit.
/// Returns normally only when not in askpass mode. Never opens a window.
pub fn run_client_if_requested() {
    let Some(port) = std::env::var_os(ENV_PORT) else {
        return;
    };
    let code = match run_client(&port.to_string_lossy()) {
        Ok(Some(answer)) => {
            let mut out = io::stdout().lock();
            let ok = out
                .write_all(answer.as_bytes())
                .and_then(|_| out.write_all(b"\n"))
                .and_then(|_| out.flush());
            if ok.is_ok() {
                0
            } else {
                1
            }
        }
        Ok(None) => 1,
        Err(e) => {
            let _ = writeln!(io::stderr(), "ratatosk askpass: {e}");
            1
        }
    };
    std::process::exit(code);
}

fn run_client(port: &str) -> io::Result<Option<String>> {
    let port: u16 = port
        .trim()
        .parse()
        .map_err(|_| io::Error::other("bad port"))?;
    let req = RelayRequest {
        token: std::env::var(ENV_TOKEN).unwrap_or_default(),
        target: std::env::var(ENV_TARGET).unwrap_or_default(),
        session: std::env::var(ENV_SESSION).unwrap_or_default(),
        prompt: std::env::args().nth(1).unwrap_or_default(),
        hint: std::env::var("SSH_ASKPASS_PROMPT").unwrap_or_default(),
    };
    let addr = SocketAddr::from((Ipv4Addr::LOCALHOST, port));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(5))?;
    let _ = stream.set_nodelay(true);
    let mut line = serde_json::to_vec(&req).map_err(io::Error::other)?;
    line.push(b'\n');
    stream.write_all(&line)?;
    stream.flush()?;
    // No read timeout: the user may take a while to answer.
    let mut reply = String::new();
    BufReader::new(stream.take(MAX_LINE)).read_line(&mut reply)?;
    if reply.trim().is_empty() {
        return Ok(None);
    }
    let reply: RelayReply = serde_json::from_str(reply.trim()).map_err(io::Error::other)?;
    Ok(reply.answer)
}

// ───────────────────────── classification ─────────────────────────

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PromptKind {
    Password,
    Otp,
    HostKey,
    Passphrase,
    Other,
    /// Information only (ssh's hint `none`): show it, nothing to type; it
    /// goes away with `prompt-closed`. Dismissing it answers null.
    Notice,
    /// A yes/no question (ssh's hint `confirm`): answer "yes" or null.
    Confirm,
}

/// Kind of prompt and whether the answer should be masked.
pub fn classify(text: &str) -> (PromptKind, bool) {
    let t = text.to_lowercase();
    if t.contains("yes/no")
        || t.contains("continue connecting")
        || t.contains("authenticity of host")
    {
        (PromptKind::HostKey, false)
    } else if t.contains("verification code")
        || t.contains("otp")
        || t.contains("one-time")
        || t.contains("one time")
    {
        (PromptKind::Otp, true)
    } else if t.contains("passphrase") {
        (PromptKind::Passphrase, true)
    } else if t.contains("password") {
        (PromptKind::Password, true)
    } else {
        (PromptKind::Other, true)
    }
}

/// [`classify`] with ssh's `SSH_ASKPASS_PROMPT` hint: `none` is a notice
/// with nothing to answer (e.g. "Confirm user presence for key …" while a
/// FIDO key waits for a touch; ssh ends it itself), `confirm` wants yes/no.
pub fn classify_with_hint(text: &str, hint: &str) -> (PromptKind, bool) {
    match hint.trim().to_ascii_lowercase().as_str() {
        "none" => (PromptKind::Notice, false),
        "confirm" => match classify(text) {
            (PromptKind::HostKey, s) => (PromptKind::HostKey, s),
            _ => (PromptKind::Confirm, false),
        },
        _ => classify(text),
    }
}

// ───────────────────────── server (app side) ─────────────────────────

/// Payload of the `ratatosk://prompt` event.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptEvent {
    pub prompt_id: String,
    /// The connect attempt that asks, so the UI can tell a repeated question
    /// (wrong answer) from another connection's first one.
    pub session_id: String,
    pub session_target: String,
    pub kind: PromptKind,
    pub text: String,
    pub secret: bool,
}

/// Payload of the `ratatosk://prompt-closed` event: the prompt can no longer be
/// answered (ssh exited, the connect attempt ended) and its dialog should go.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PromptClosed {
    pub prompt_id: String,
}

#[derive(Debug, Clone)]
pub enum AskpassEvent {
    Prompt(PromptEvent),
    Closed(PromptClosed),
}

type Notify = Box<dyn Fn(AskpassEvent) + Send + Sync>;

struct PendingPrompt {
    session: String,
    /// A notice (not a question): dismissing it is not cancelling the login.
    notice: bool,
    tx: mpsc::Sender<Option<String>>,
}

pub struct Askpass {
    port: u16,
    /// Placeholder handed out by [`env`](Self::env); never accepted. Each
    /// connect attempt gets its own token from
    /// [`register_attempt`](Self::register_attempt).
    token: String,
    /// Connect attempt (session id) → its token. Only listed attempts may prompt.
    tokens: Mutex<HashMap<String, String>>,
    pending: Mutex<HashMap<String, PendingPrompt>>,
    /// Connection attempts in which the user cancelled a prompt.
    cancelled: Mutex<HashSet<String>>,
    /// Connections being handled right now (capped).
    active: Arc<AtomicUsize>,
    notify: Notify,
}

/// Most askpass connections handled at once; more are dropped.
const MAX_ACTIVE: usize = 16;

/// What a spawned ssh needs in its environment to reach us.
#[derive(Debug, Clone)]
pub struct AskpassEnv {
    pub exe: PathBuf,
    pub port: u16,
    pub token: String,
}

/// Environment that makes ssh ask through us: `SSH_ASKPASS` (this exe),
/// `SSH_ASKPASS_REQUIRE=force` (ssh ≥ 8.4 then uses askpass even with a tty
/// and without `DISPLAY`), and where to reach the listener.
///
/// `DISPLAY` is set only on Windows, where OpenSSH builds before 8.4 behave
/// as if it were required. On macOS/Linux the user's own `DISPLAY` (if any)
/// is left alone: `force` doesn't need it, and a made-up value would leak into
/// ProxyCommand helpers.
///
/// `path` is the `PATH` the process would get without this (see [`by_name`]).
pub fn ssh_env(
    ap: &AskpassEnv,
    token: &str,
    target: &str,
    session: &str,
    path: Option<OsString>,
) -> Vec<(&'static str, OsString)> {
    let mut v: Vec<(&'static str, OsString)> = vec![("SSH_ASKPASS_REQUIRE", "force".into())];
    if cfg!(windows) {
        v.push(("DISPLAY", "ratatosk:0".into()));
    }
    match by_name(&ap.exe, path).filter(|_| cfg!(windows)) {
        Some((name, path)) => v.extend([
            ("SSH_ASKPASS", name),
            ("PATH", path),
            // git runs ssh in the repository, and Windows looks there before
            // PATH: a file of our name in it must not be started
            ("NoDefaultCurrentDirectoryInExePath", "1".into()),
        ]),
        None => v.push(("SSH_ASKPASS", ap.exe.clone().into_os_string())),
    }
    v.extend([
        (ENV_PORT, ap.port.to_string().into()),
        (ENV_TOKEN, token.into()),
        (ENV_TARGET, target.into()),
        (ENV_SESSION, session.into()),
    ]);
    v
}

/// OpenSSH for Windows cannot start an askpass program whose path has letters
/// outside ASCII (a Korean user name; short names keep such letters). It finds
/// one by its bare name on `PATH`: that name, and `path` with its folder first.
/// None for a path that works as it is.
fn by_name(exe: &Path, path: Option<OsString>) -> Option<(OsString, OsString)> {
    if exe.to_str().is_some_and(str::is_ascii) {
        return None;
    }
    let name = exe.file_name()?.to_os_string();
    let path = path.unwrap_or_default();
    let dirs = std::iter::once(exe.parent()?.to_path_buf()).chain(std::env::split_paths(&path));
    Some((name, std::env::join_paths(dirs).ok()?))
}

fn new_token() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}

impl Askpass {
    /// Binds the loopback listener and starts accepting in a background thread.
    pub fn start(
        notify: impl Fn(AskpassEvent) + Send + Sync + 'static,
    ) -> io::Result<Arc<Askpass>> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))?;
        let port = listener.local_addr()?.port();
        let me = Arc::new(Askpass {
            port,
            token: new_token(),
            tokens: Mutex::new(HashMap::new()),
            pending: Mutex::new(HashMap::new()),
            cancelled: Mutex::new(HashSet::new()),
            active: Arc::new(AtomicUsize::new(0)),
            notify: Box::new(notify),
        });
        let weak = Arc::downgrade(&me);
        std::thread::Builder::new()
            .name("askpass-listener".into())
            .spawn(move || {
                for stream in listener.incoming() {
                    let Some(me) = weak.upgrade() else { break };
                    let Ok(stream) = stream else { continue };
                    if me.active.fetch_add(1, Ordering::SeqCst) >= MAX_ACTIVE {
                        me.active.fetch_sub(1, Ordering::SeqCst);
                        continue; // dropping the stream closes it
                    }
                    let active = me.active.clone();
                    let spawned = std::thread::Builder::new()
                        .name("askpass-conn".into())
                        .spawn(move || {
                            me.handle(stream);
                            active.fetch_sub(1, Ordering::SeqCst);
                        });
                    if spawned.is_err() {
                        // The closure (and its counter decrement) never ran.
                        if let Some(me) = weak.upgrade() {
                            me.active.fetch_sub(1, Ordering::SeqCst);
                        }
                    }
                }
            })?;
        Ok(me)
    }

    /// A fresh token for one connect attempt; valid until
    /// [`abandon_session`](Self::abandon_session) for that attempt.
    pub fn register_attempt(&self, session: &str) -> String {
        let token = new_token();
        lock(&self.tokens).insert(session.to_string(), token.clone());
        token
    }

    /// Whether a prompt of this attempt is waiting for the user.
    pub fn has_open_prompt(&self, session: &str) -> bool {
        lock(&self.pending).values().any(|p| p.session == session)
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    /// Environment for ssh, with this executable as the askpass program.
    pub fn env(&self) -> io::Result<AskpassEnv> {
        Ok(AskpassEnv {
            exe: askpass_exe_path()?,
            port: self.port,
            token: self.token.clone(),
        })
    }

    /// The connect attempt to stop when the user cancels this prompt: ssh would
    /// otherwise just ask again (up to NumberOfPasswordPrompts times). None for
    /// notices and prompts that are gone.
    pub fn attempt_to_cancel(&self, prompt_id: &str) -> Option<String> {
        lock(&self.pending)
            .get(prompt_id)
            .filter(|p| !p.notice && !p.session.is_empty())
            .map(|p| p.session.clone())
    }

    /// Delivers the user's answer (`None` = cancel). False if the prompt is gone.
    pub fn answer(&self, prompt_id: &str, answer: Option<String>) -> bool {
        let tx = self
            .pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(prompt_id);
        match tx {
            Some(p) => p.tx.send(answer).is_ok(),
            None => false,
        }
    }

    /// Ends every open prompt of a connection attempt that is over (ssh gone
    /// or the attempt finished): the askpass processes get "no answer" and
    /// exit, and the UI gets `prompt-closed` for each.
    pub fn abandon_session(&self, session: &str) {
        lock(&self.tokens).remove(session);
        lock(&self.cancelled).remove(session);
        let gone: Vec<String> = {
            let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            let ids: Vec<String> = pending
                .iter()
                .filter(|(_, p)| p.session == session)
                .map(|(id, _)| id.clone())
                .collect();
            for id in &ids {
                pending.remove(id); // dropping the sender wakes the waiting thread
            }
            ids
        };
        for prompt_id in gone {
            log::info!("askpass: prompt closed (connection attempt ended)");
            (self.notify)(AskpassEvent::Closed(PromptClosed { prompt_id }));
        }
    }

    /// True (once) if the user cancelled a prompt during this connection attempt.
    pub fn take_cancelled(&self, session: &str) -> bool {
        self.cancelled
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(session)
    }

    fn handle(&self, stream: TcpStream) {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
        let Ok(read_half) = stream.try_clone() else {
            return;
        };
        let mut line = String::new();
        if BufReader::new(read_half.take(MAX_LINE))
            .read_line(&mut line)
            .is_err()
        {
            return;
        }
        let Ok(req) = serde_json::from_str::<RelayRequest>(line.trim()) else {
            return;
        };
        // Only a connect attempt in progress, with its own token, may prompt.
        let expected = lock(&self.tokens).get(&req.session).cloned();
        match expected {
            Some(t) if constant_time_eq(req.token.as_bytes(), t.as_bytes()) => {}
            _ => {
                log::warn!("askpass: rejected a request with an unknown token or attempt");
                return;
            }
        }
        let prompt_id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = mpsc::channel();
        let text = req.prompt.trim_end().to_string();
        let (kind, secret) = classify_with_hint(&text, &req.hint);
        self.pending
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(
                prompt_id.clone(),
                PendingPrompt {
                    session: req.session.clone(),
                    notice: kind == PromptKind::Notice,
                    tx,
                },
            );

        // Never log answers; the prompt kind and target are enough.
        log::info!("askpass: {kind:?} prompt for {}", req.target);
        (self.notify)(AskpassEvent::Prompt(PromptEvent {
            prompt_id: prompt_id.clone(),
            session_id: req.session.clone(),
            session_target: req.target.clone(),
            kind,
            text,
            secret,
        }));

        // Wait for the answer; give up if ssh (and with it the askpass
        // process) went away in the meantime.
        let answer = loop {
            match rx.recv_timeout(Duration::from_millis(500)) {
                Ok(a) => break a,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    // Abandoned by abandon_session, which already told the UI.
                    let mut w = &stream;
                    let _ = w.write_all(b"{\"answer\":null}\n").and_then(|_| w.flush());
                    return;
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    if peer_closed(&stream) {
                        let removed = self
                            .pending
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .remove(&prompt_id)
                            .is_some();
                        if removed {
                            log::info!("askpass: prompt closed (ssh went away)");
                            (self.notify)(AskpassEvent::Closed(PromptClosed { prompt_id }));
                        }
                        return;
                    }
                }
            }
        };
        // Dismissing a notice is not cancelling the login.
        if answer.is_none() && kind != PromptKind::Notice {
            log::info!("askpass: prompt cancelled");
            if !req.session.is_empty() {
                self.cancelled
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(req.session.clone());
            }
        }
        let mut out = match serde_json::to_vec(&RelayReply { answer }) {
            Ok(v) => v,
            Err(_) => return,
        };
        out.push(b'\n');
        let mut w = &stream;
        let _ = w.write_all(&out).and_then(|_| w.flush());
    }
}

fn peer_closed(stream: &TcpStream) -> bool {
    if stream.set_nonblocking(true).is_err() {
        return false;
    }
    let mut buf = [0u8; 1];
    let closed = match stream.peek(&mut buf) {
        Ok(0) => true,
        Ok(_) => false,
        Err(e) if e.kind() == io::ErrorKind::WouldBlock => false,
        Err(_) => true,
    };
    let _ = stream.set_nonblocking(false);
    closed
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Path of this executable for `SSH_ASKPASS`. OpenSSH for Windows 9.5 handles
/// a path with spaces (tested); the 8.3 short path, when the volume has one,
/// is used anyway as cheap insurance for other builds. Without 8.3 names the
/// long path is used as is. Letters outside ASCII are [`ssh_env`]'s business.
///
/// macOS/Linux: ssh `exec`s the path directly (no shell), so spaces are fine.
/// Inside an AppImage this is the binary in the mounted image, which exists
/// while the app runs; ssh inherits the app's environment (the image's
/// library path included), so the askpass process starts like the app did.
pub fn askpass_exe_path() -> io::Result<PathBuf> {
    let exe = std::env::current_exe()?;
    #[cfg(windows)]
    {
        if exe.to_string_lossy().contains(' ') {
            if let Some(short) = short_path(&exe) {
                return Ok(short);
            }
        }
    }
    Ok(exe)
}

#[cfg(windows)]
fn short_path(p: &std::path::Path) -> Option<PathBuf> {
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use windows_sys::Win32::Storage::FileSystem::GetShortPathNameW;
    let wide: Vec<u16> = p.as_os_str().encode_wide().chain(Some(0)).collect();
    // SAFETY: `wide` is NUL-terminated; the buffer length passed matches its allocation.
    let needed = unsafe { GetShortPathNameW(wide.as_ptr(), std::ptr::null_mut(), 0) };
    if needed == 0 {
        return None;
    }
    let mut buf = vec![0u16; needed as usize];
    let n = unsafe { GetShortPathNameW(wide.as_ptr(), buf.as_mut_ptr(), needed) };
    if n == 0 || n >= needed {
        return None;
    }
    buf.truncate(n as usize);
    let short = PathBuf::from(OsString::from_wide(&buf));
    if short.to_string_lossy().contains(' ') {
        None
    } else {
        Some(short)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_openssh_prompts() {
        let host = "The authenticity of host '[127.0.0.1]:2222 ([127.0.0.1]:2222)' can't be established.\n\
                    ED25519 key fingerprint is SHA256:abc.\n\
                    Are you sure you want to continue connecting (yes/no/[fingerprint])?";
        assert_eq!(classify(host), (PromptKind::HostKey, false));
        assert_eq!(
            classify("dev@localhost's password: "),
            (PromptKind::Password, true)
        );
        assert_eq!(
            classify("(dev@host) Password: "),
            (PromptKind::Password, true)
        );
        assert_eq!(
            classify("Enter passphrase for key 'C:\\Users\\x/.ssh/id_ed25519': "),
            (PromptKind::Passphrase, true)
        );
        assert_eq!(classify("Verification code: "), (PromptKind::Otp, true));
        assert_eq!(classify("Enter your OTP: "), (PromptKind::Otp, true));
        assert_eq!(
            classify("One-time password (OATH) for `dev':"),
            (PromptKind::Otp, true)
        );
        assert_eq!(classify("PIN for token: "), (PromptKind::Other, true));
    }

    #[test]
    fn classifies_git_for_windows_host_key_prompt() {
        let text =
            "The authenticity of host '[nas.example]:2222 ([192.0.2.7]:2222)' can't be established.
                    ED25519 key fingerprint is SHA256:abc.
                    This key is not known by any other names.
                    Are you sure you want to continue connecting (yes/no/[fingerprint])?";
        assert_eq!(classify(text), (PromptKind::HostKey, false));
        assert_eq!(
            classify_with_hint(text, "confirm"),
            (PromptKind::HostKey, false)
        );
    }

    #[test]
    fn askpass_with_a_non_ascii_path_is_found_by_name() {
        let old = std::env::join_paths(["first", "second"]).unwrap();
        for plain in ["app/ratatosk.exe", "my app/ratatosk.exe"] {
            assert!(by_name(Path::new(plain), Some(old.clone())).is_none());
        }
        let exe = Path::new("사용자 이름").join("ratatosk.exe");
        let (name, path) = by_name(&exe, Some(old)).unwrap();
        assert_eq!(name, "ratatosk.exe");
        let dirs: Vec<PathBuf> = std::env::split_paths(&path).collect();
        assert_eq!(dirs, ["사용자 이름", "first", "second"].map(PathBuf::from));

        let ap = AskpassEnv {
            exe: exe.clone(),
            port: 1,
            token: "t".into(),
        };
        let env = ssh_env(&ap, "t", "dev@h", "s1", None);
        let get = |k: &str| env.iter().find(|(n, _)| *n == k).map(|(_, v)| v.clone());
        if cfg!(windows) {
            assert_eq!(get("SSH_ASKPASS").unwrap(), "ratatosk.exe");
            assert!(get("PATH").is_some());
            assert!(get("NoDefaultCurrentDirectoryInExePath").is_some());
        } else {
            assert_eq!(get("SSH_ASKPASS").unwrap(), exe.as_os_str());
            assert!(get("PATH").is_none());
        }
    }

    #[test]
    fn prompt_event_json_shape() {
        let ev = PromptEvent {
            prompt_id: "p".into(),
            session_id: "s1".into(),
            session_target: "dev@h".into(),
            kind: PromptKind::HostKey,
            text: "t".into(),
            secret: false,
        };
        let v = serde_json::to_value(&ev).unwrap();
        assert_eq!(
            v,
            serde_json::json!({"promptId": "p", "sessionId": "s1", "sessionTarget": "dev@h", "kind": "hostKey", "text": "t", "secret": false})
        );
    }

    fn relay(port: u16, token: &str, prompt: &str) -> io::Result<Option<String>> {
        let req = RelayRequest {
            token: token.into(),
            target: "dev@h".into(),
            session: "s1".into(),
            prompt: prompt.into(),
            hint: String::new(),
        };
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port))?;
        let mut line = serde_json::to_vec(&req).unwrap();
        line.push(b'\n');
        stream.write_all(&line)?;
        let mut reply = String::new();
        BufReader::new(stream).read_line(&mut reply)?;
        if reply.trim().is_empty() {
            return Ok(None);
        }
        Ok(serde_json::from_str::<RelayReply>(reply.trim())
            .unwrap()
            .answer)
    }

    fn start_collecting() -> (Arc<Askpass>, mpsc::Receiver<AskpassEvent>) {
        let (tx, rx) = mpsc::channel::<AskpassEvent>();
        let tx = Mutex::new(tx);
        let ap = Askpass::start(move |ev| {
            let _ = tx.lock().unwrap().send(ev);
        })
        .unwrap();
        (ap, rx)
    }

    fn next_prompt(rx: &mpsc::Receiver<AskpassEvent>) -> PromptEvent {
        match rx.recv_timeout(Duration::from_secs(5)).unwrap() {
            AskpassEvent::Prompt(p) => p,
            other => panic!("expected a prompt, got {other:?}"),
        }
    }

    fn next_closed(rx: &mpsc::Receiver<AskpassEvent>) -> PromptClosed {
        match rx.recv_timeout(Duration::from_secs(5)).unwrap() {
            AskpassEvent::Closed(c) => c,
            other => panic!("expected prompt-closed, got {other:?}"),
        }
    }

    #[test]
    fn relay_answers_cancels_and_rejects_bad_token() {
        let (ap, rx) = start_collecting();
        let port = ap.port();
        let token = ap.register_attempt("s1");

        // answered
        let t = token.clone();
        let h = std::thread::spawn(move || relay(port, &t, "dev@h's password: "));
        let ev = next_prompt(&rx);
        assert_eq!(ev.kind, PromptKind::Password);
        assert_eq!(ev.session_target, "dev@h");
        assert_eq!(ev.session_id, "s1");
        assert!(ap.answer(&ev.prompt_id, Some("hunter2".into())));
        assert_eq!(h.join().unwrap().unwrap(), Some("hunter2".into()));
        assert!(
            !ap.answer(&ev.prompt_id, Some("again".into())),
            "answered prompt is gone"
        );
        assert!(!ap.take_cancelled("s1"));

        // cancelled
        let t = token.clone();
        let h = std::thread::spawn(move || relay(port, &t, "Are you sure (yes/no)?"));
        let ev = next_prompt(&rx);
        assert_eq!(ev.kind, PromptKind::HostKey);
        // cancelling a question stops its connect attempt (lib.rs answer_prompt)
        assert_eq!(ap.attempt_to_cancel(&ev.prompt_id), Some("s1".to_string()));
        assert!(ap.answer(&ev.prompt_id, None));
        assert_eq!(
            ap.attempt_to_cancel(&ev.prompt_id),
            None,
            "answered prompt is gone"
        );
        assert_eq!(h.join().unwrap().unwrap(), None);
        assert!(ap.take_cancelled("s1"));
        assert!(!ap.take_cancelled("s1"));

        // bad token: no event, connection closed without an answer
        let r = relay(port, "wrong", "password: ").unwrap();
        assert_eq!(r, None);
        assert!(rx.recv_timeout(Duration::from_millis(300)).is_err());

        // The app-wide placeholder token and another attempt's token are refused,
        // and so is any token once its attempt ended.
        assert_eq!(relay(port, &ap.token.clone(), "password: ").unwrap(), None);
        let other = ap.register_attempt("s9"); // relay() always claims session "s1"
        assert_eq!(relay(port, &other, "password: ").unwrap(), None);
        ap.abandon_session("s1");
        assert_eq!(relay(port, &token, "password: ").unwrap(), None);
        assert!(rx.recv_timeout(Duration::from_millis(300)).is_err());
    }

    #[test]
    fn hints() {
        assert_eq!(
            classify_with_hint("Confirm user presence for key ED25519-SK SHA256:x", "none"),
            (PromptKind::Notice, false)
        );
        assert_eq!(
            classify_with_hint("Allow use of key id_ed25519?", "confirm"),
            (PromptKind::Confirm, false)
        );
        assert_eq!(
            classify_with_hint("Are you sure (yes/no)?", "confirm"),
            (PromptKind::HostKey, false)
        );
        assert_eq!(
            classify_with_hint("dev@h's password: ", ""),
            (PromptKind::Password, true)
        );
        let v = serde_json::to_value(PromptKind::Notice).unwrap();
        assert_eq!(v, "notice");
    }

    #[test]
    fn abandoned_prompts_close() {
        let (ap, rx) = start_collecting();
        let port = ap.port();

        // The connection attempt ends while a prompt is open.
        let t = ap.register_attempt("s1");
        let h = std::thread::spawn(move || relay(port, &t, "password: "));
        let ev = next_prompt(&rx);
        ap.abandon_session("other-session");
        assert!(
            rx.recv_timeout(Duration::from_millis(200)).is_err(),
            "other sessions untouched"
        );
        ap.abandon_session("s1");
        assert_eq!(next_closed(&rx).prompt_id, ev.prompt_id);
        assert_eq!(h.join().unwrap().unwrap(), None);
        assert!(!ap.take_cancelled("s1"), "abandoning is not a user cancel");
        assert!(!ap.answer(&ev.prompt_id, Some("late".into())));

        // The askpass process (ssh) goes away while a prompt is open.
        let req = RelayRequest {
            token: ap.register_attempt("s2"),
            target: "dev@h".into(),
            session: "s2".into(),
            prompt: "password: ".into(),
            hint: String::new(),
        };
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
        let mut line = serde_json::to_vec(&req).unwrap();
        line.push(b'\n');
        stream.write_all(&line).unwrap();
        let ev = next_prompt(&rx);
        drop(stream);
        assert_eq!(next_closed(&rx).prompt_id, ev.prompt_id);
        assert!(!ap.answer(&ev.prompt_id, Some("late".into())));
    }

    #[test]
    fn prompt_closed_json_shape() {
        let v = serde_json::to_value(PromptClosed {
            prompt_id: "p".into(),
        })
        .unwrap();
        assert_eq!(v, serde_json::json!({"promptId": "p"}));
    }
}
