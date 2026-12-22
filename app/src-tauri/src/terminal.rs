//! Built-in terminal: an interactive login shell on the same host, in the
//! repository folder.
//!
//! A second ssh process per terminal, run inside a pseudo terminal (ConPTY on
//! Windows, a pty on macOS/Linux, both through `portable-pty`), with `-tt` and
//! the remote command `sh -c 'cd -- <dir>; exec "${SHELL:-/bin/sh}" -l'`.
//! Prompts (password, host key, …) go through the same askpass relay as
//! connections. Output is batched (about every 8 ms) and sent as base64 so a
//! UTF-8 sequence split across reads arrives intact.
//!
//! Lifetime: on Windows ssh sits in a job object, on macOS/Linux it leads its
//! own session (portable-pty runs `setsid`), and closing kills the job or the
//! process group. If the app dies, the job closes (Windows) or the pty master
//! closes and the kernel hangs up the session (macOS/Linux).
//!
//! Bridge contract: "Terminal" in docs/spec.md.

use crate::askpass::{self, AskpassEnv};
use crate::session::job::Job;
use crate::session::{find_ssh, msg_ssh_missing};
use base64::Engine as _;
use portable_pty::{ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

pub const EV_TERMINAL: &str = "ratatosk://terminal";

/// Output is collected this long before it is sent.
const BATCH: Duration = Duration::from_millis(8);
/// A batch is sent early once it is this big.
const MAX_BATCH: usize = 256 * 1024;
/// Largest `terminal_write` accepted (decoded).
const MAX_WRITE: usize = 1024 * 1024;
/// Device status report "where is the cursor?" (`ESC [ 6 n`).
const CURSOR_QUERY: &[u8] = b"\x1b[6n";

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

// ───────────────────────── remote command ─────────────────────────

/// Bytes that may appear as they are inside a double-quoted sh word (and
/// inside the outer single quotes in every common login shell).
fn is_plain(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b"/._-+,:@=~ ".contains(&b)
}

/// A double-quoted sh word that expands to exactly `s`. Bytes outside a small
/// plain set are written as octal escapes and decoded by `printf`, so the word
/// never contains `'`, `\\` next to a quote, `$(` from the input, or anything
/// a login shell (bash, zsh, fish, csh) would treat specially inside the
/// outer single quotes.
fn dq_word(s: &str) -> String {
    if s.bytes().all(is_plain) {
        return format!("\"{s}\"");
    }
    let mut enc = String::new();
    for b in s.bytes() {
        if is_plain(b) {
            enc.push(b as char);
        } else {
            enc.push_str(&format!("\\{b:03o}"));
        }
    }
    format!("\"$(printf \"{enc}\")\"")
}

/// The `cd` target: `~` and `~/…` start at `$HOME`.
fn cd_arg(path: &str) -> String {
    if path == "~" {
        "\"$HOME\"".into()
    } else if let Some(rest) = path.strip_prefix("~/") {
        format!("\"$HOME\"/{}", dq_word(rest))
    } else {
        dq_word(path)
    }
}

/// The remote command for a terminal in `cwd` (empty = the login directory).
///
/// `sh -c '<script>'` on one line with no single quote and no backslash inside
/// the quotes, like the bootstrap command, so it means the same whatever the
/// login shell is. A folder that can't be entered leaves the shell in the
/// login directory (sh prints why).
pub fn remote_command(cwd: &str) -> Result<String, String> {
    if cwd.chars().any(|c| c == '\0' || c == '\n' || c == '\r') {
        return Err(tr!(
            "폴더 경로가 올바르지 않습니다.",
            "That folder path isn't valid."
        )
        .into());
    }
    let shell = "exec \"${SHELL:-/bin/sh}\" -l";
    let script = if cwd.trim().is_empty() {
        shell.to_string()
    } else {
        format!("cd -- {}; {shell}", cd_arg(cwd))
    };
    debug_assert!(!script.contains('\'') && !script.contains("\\\\"));
    Ok(format!("sh -c '{script}'"))
}

/// ssh options for a terminal. Unlike a session, the user's config otherwise
/// applies as in their own terminal (agent forwarding included); only what
/// would conflict is turned off: a configured `RemoteCommand` (we send one),
/// forwards (bind conflicts with the session or a terminal) and X11.
pub const TERMINAL_SSH_OPTIONS: &[&str] = &[
    "-tt",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    "-o",
    "ConnectTimeout=15",
    "-o",
    "RemoteCommand=none",
    "-o",
    "ClearAllForwardings=yes",
    "-o",
    "ForwardX11=no",
];

/// What `terminal_open` needs.
pub struct OpenOptions {
    pub target: String,
    pub cwd: String,
    pub cols: u16,
    pub rows: u16,
    /// Askpass env and this terminal's token.
    pub askpass: Option<(AskpassEnv, String)>,
    pub extra_ssh_args: Vec<String>,
    pub ssh_path: Option<PathBuf>,
}

/// The ssh command line for a terminal (`id` tags its askpass prompts).
pub fn ssh_command(id: &str, opts: &OpenOptions) -> Result<CommandBuilder, String> {
    let target = crate::hosts::resolve_target(&opts.target, &crate::hosts::alias_names())?;
    let ssh = opts
        .ssh_path
        .clone()
        .or_else(find_ssh)
        .ok_or_else(msg_ssh_missing)?;
    let mut cmd = CommandBuilder::new(&ssh);
    cmd.args(TERMINAL_SSH_OPTIONS);
    if let Some(port) = target.port {
        cmd.arg("-p");
        cmd.arg(port.to_string());
    }
    cmd.args(&opts.extra_ssh_args);
    cmd.arg("--");
    cmd.arg(&target.destination);
    cmd.arg(remote_command(&opts.cwd)?);
    // ssh sends TERM for the remote pty; xterm.js speaks xterm-256color.
    cmd.env("TERM", "xterm-256color");
    for v in [
        askpass::ENV_PORT,
        askpass::ENV_TOKEN,
        askpass::ENV_TARGET,
        askpass::ENV_SESSION,
    ] {
        cmd.env_remove(v);
    }
    if let Some((ap, token)) = &opts.askpass {
        let path = cmd.get_env("PATH").map(|p| p.to_os_string());
        for (k, v) in askpass::ssh_env(ap, token, opts.target.trim(), id, path) {
            cmd.env(k, v);
        }
    }
    if let Some(home) = crate::hosts::home_dir() {
        cmd.cwd(home);
    }
    Ok(cmd)
}

/// A shell on this computer in `cwd` (the home folder when it is empty or not a
/// folder): `pwsh` or Windows PowerShell on Windows, `$SHELL` elsewhere.
pub fn local_command(cwd: &str) -> Result<CommandBuilder, String> {
    if cwd.chars().any(|c| matches!(c, '\0' | '\n' | '\r')) {
        return Err(tr!(
            "폴더 경로가 올바르지 않습니다.",
            "That folder path isn't valid."
        )
        .into());
    }
    let mut cmd = CommandBuilder::new(crate::local::terminal_shell());
    if cfg!(windows) {
        cmd.arg("-NoLogo");
    } else {
        cmd.arg("-l");
    }
    cmd.env("TERM", "xterm-256color");
    for v in [
        askpass::ENV_PORT,
        askpass::ENV_TOKEN,
        askpass::ENV_TARGET,
        askpass::ENV_SESSION,
    ] {
        cmd.env_remove(v);
    }
    let dir = Some(PathBuf::from(cwd.trim()))
        .filter(|d| !cwd.trim().is_empty() && d.is_dir())
        .or_else(crate::hosts::home_dir);
    if let Some(d) = dir {
        cmd.cwd(d);
    }
    Ok(cmd)
}

// ───────────────────────── terminal process ─────────────────────────

/// Where output and the end of a terminal go.
pub trait TerminalSink: Send + Sync + 'static {
    fn data(&self, terminal_id: &str, bytes: &[u8]);
    /// Last call for this terminal. `code` is None when it was killed or unknown.
    fn exit(&self, terminal_id: &str, code: Option<i32>);
}

pub struct Terminal {
    pub id: String,
    input: Mutex<Option<mpsc::Sender<Vec<u8>>>>,
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    killer: Mutex<Box<dyn ChildKiller + Send + Sync>>,
    job: Option<Job>,
    kill_requested: AtomicBool,
    closed: AtomicBool,
}

impl std::fmt::Debug for Terminal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Terminal").field("id", &self.id).finish()
    }
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        rows: rows.clamp(1, 1000),
        cols: cols.clamp(1, 1000),
        pixel_width: 0,
        pixel_height: 0,
    }
}

fn exit_code(st: &portable_pty::ExitStatus) -> Option<i32> {
    if st.signal().is_some() {
        None
    } else {
        i32::try_from(st.exit_code()).ok()
    }
}

impl Terminal {
    /// Starts `cmd` in a new pty of `cols`×`rows`. `on_end` runs after the
    /// sink's `exit`, on the output thread.
    pub fn spawn(
        id: String,
        cmd: CommandBuilder,
        cols: u16,
        rows: u16,
        sink: Arc<dyn TerminalSink>,
        on_end: Box<dyn FnOnce() + Send>,
    ) -> Result<Arc<Terminal>, String> {
        let pair = portable_pty::native_pty_system()
            .openpty(size(cols, rows))
            .map_err(|e| e.to_string())?;
        let job = Job::new();
        let mut child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
        // Only the child may hold the slave, or output never ends.
        drop(pair.slave);
        if let Some(j) = &job {
            #[cfg(windows)]
            let adopted = child.as_raw_handle().is_some_and(|h| j.adopt_handle(h));
            #[cfg(unix)]
            let adopted = child.process_id().is_some_and(|p| j.adopt_pid(p));
            #[cfg(not(any(windows, unix)))]
            let adopted = false;
            if !adopted {
                log::warn!("terminal {id}: could not put ssh into its job");
            }
        }
        let master = pair.master;
        let reader = master.try_clone_reader().map_err(|e| e.to_string())?;
        let writer = master.take_writer().map_err(|e| e.to_string())?;

        let (in_tx, in_rx) = mpsc::channel::<Vec<u8>>();
        let term = Arc::new(Terminal {
            id: id.clone(),
            input: Mutex::new(Some(in_tx.clone())),
            master: Mutex::new(Some(master)),
            killer: Mutex::new(child.clone_killer()),
            job,
            kill_requested: AtomicBool::new(false),
            closed: AtomicBool::new(false),
        });

        // Input: one thread, so keystrokes keep their order and a full pipe
        // never blocks the caller.
        spawn_thread("terminal-input", move || {
            let mut writer = writer;
            for chunk in in_rx {
                if writer
                    .write_all(&chunk)
                    .and_then(|_| writer.flush())
                    .is_err()
                {
                    break;
                }
            }
        })?;

        // Output: raw reads go to the batching thread.
        // ConPTY (started with PSEUDOCONSOLE_INHERIT_CURSOR by portable-pty)
        // first asks for the cursor position and shows nothing until it gets
        // an answer. The UI may not be listening yet, so answer that first
        // query here ("top left") and don't pass it on.
        let mut cursor_query = cfg!(windows).then_some(in_tx);
        let (out_tx, out_rx) = mpsc::channel::<Vec<u8>>();
        spawn_thread("terminal-read", move || {
            let mut reader = reader;
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                match reader.read(&mut buf) {
                    // EOF, or EIO once the slave side is gone (unix).
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        let mut chunk = &buf[..n];
                        if let Some(tx) = cursor_query.take() {
                            if let Some(rest) = chunk.strip_prefix(CURSOR_QUERY) {
                                let _ = tx.send(b"\x1b[1;1R".to_vec());
                                chunk = rest;
                            }
                        }
                        if !chunk.is_empty() && out_tx.send(chunk.to_vec()).is_err() {
                            break;
                        }
                    }
                }
            }
        })?;

        // Exit: once ssh is gone, kill what it left (job/group). ConPTY only
        // ends its output when the pseudo console closes, so close it then.
        let (code_tx, code_rx) = mpsc::channel::<Option<i32>>();
        let t = term.clone();
        spawn_thread("terminal-wait", move || {
            let code = child.wait().ok().and_then(|st| exit_code(&st));
            if let Some(j) = &t.job {
                j.terminate();
            }
            let _ = code_tx.send(code);
            if cfg!(windows) {
                // Let ConPTY hand over the last output first.
                std::thread::sleep(Duration::from_millis(100));
                t.drop_master();
            }
        })?;

        let t = term.clone();
        spawn_thread("terminal-out", move || {
            pump_output(&t.id, &out_rx, sink.as_ref());
            let code = code_rx.recv().ok().flatten();
            t.closed.store(true, Ordering::SeqCst);
            t.drop_master();
            *lock(&t.input) = None;
            // Killed by us: the exit code is the signal's, not the shell's.
            let code = if t.kill_requested.load(Ordering::SeqCst) {
                None
            } else {
                code
            };
            sink.exit(&t.id, code);
            on_end();
        })?;
        Ok(term)
    }

    fn drop_master(&self) {
        let m = lock(&self.master).take();
        drop(m);
    }

    /// Sends keystrokes (or pasted text) to the shell.
    pub fn write(&self, data: Vec<u8>) -> Result<(), String> {
        match lock(&self.input).as_ref() {
            Some(tx) if tx.send(data).is_ok() => Ok(()),
            _ => Err(msg_terminal_closed()),
        }
    }

    pub fn resize(&self, cols: u16, rows: u16) -> Result<(), String> {
        match lock(&self.master).as_ref() {
            Some(m) => m.resize(size(cols, rows)).map_err(|e| e.to_string()),
            None => Err(msg_terminal_closed()),
        }
    }

    /// Kills ssh and whatever it started. The sink's `exit` follows.
    pub fn close(&self) {
        self.kill_requested.store(true, Ordering::SeqCst);
        let _ = lock(&self.killer).kill();
        if let Some(j) = &self.job {
            j.terminate();
        }
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }
}

fn spawn_thread(name: &str, f: impl FnOnce() + Send + 'static) -> Result<(), String> {
    std::thread::Builder::new()
        .name(name.into())
        .spawn(f)
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// Forwards output in batches: whatever arrives within [`BATCH`] of the first
/// chunk (up to [`MAX_BATCH`]) goes out as one `data` call. Returns at EOF.
fn pump_output(id: &str, rx: &mpsc::Receiver<Vec<u8>>, sink: &dyn TerminalSink) {
    let mut buf: Vec<u8> = Vec::new();
    while let Ok(first) = rx.recv() {
        buf.extend_from_slice(&first);
        let deadline = Instant::now() + BATCH;
        let mut eof = false;
        while buf.len() < MAX_BATCH {
            let left = deadline.saturating_duration_since(Instant::now());
            match rx.recv_timeout(left) {
                Ok(more) => buf.extend_from_slice(&more),
                Err(mpsc::RecvTimeoutError::Timeout) => break,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    eof = true;
                    break;
                }
            }
        }
        sink.data(id, &buf);
        buf.clear();
        if eof {
            return;
        }
    }
}

fn msg_terminal_closed() -> String {
    tr!("터미널이 닫혔습니다.", "The terminal is closed.").into()
}

// ───────────────────────── Tauri bridge ─────────────────────────

/// Open terminals by id.
#[derive(Default)]
pub struct Terminals(Mutex<HashMap<String, Arc<Terminal>>>);

impl Terminals {
    fn get(&self, id: &str) -> Option<Arc<Terminal>> {
        lock(&self.0).get(id).cloned()
    }

    /// Removes every terminal from the table without killing it (the caller closes them off
    /// the UI thread).
    pub fn take_all(&self) -> Vec<Arc<Terminal>> {
        lock(&self.0).drain().map(|(_, t)| t).collect()
    }

    /// Kills every terminal (app exit); returns how many.
    pub fn close_all(&self) -> usize {
        let all = self.take_all();
        for t in &all {
            t.close();
        }
        all.len()
    }

    /// Closes the terminal whose askpass prompt the user cancelled (ssh would
    /// only ask again). False if `id` is not a terminal.
    pub fn close_for_cancelled_prompt(&self, id: &str) -> bool {
        match self.get(id) {
            Some(t) => {
                log::info!("terminal {id}: prompt cancelled, closing");
                t.close();
                true
            }
            None => false,
        }
    }
}

/// Payload of `ratatosk://terminal`: `data` (base64 output) or `exit`.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TerminalEvent {
    pub terminal_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit: Option<TerminalExit>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct TerminalExit {
    pub code: Option<i32>,
}

impl TerminalEvent {
    pub fn data(id: &str, bytes: &[u8]) -> Self {
        TerminalEvent {
            terminal_id: id.into(),
            data: Some(base64::engine::general_purpose::STANDARD.encode(bytes)),
            exit: None,
        }
    }
    pub fn exit(id: &str, code: Option<i32>) -> Self {
        TerminalEvent {
            terminal_id: id.into(),
            data: None,
            exit: Some(TerminalExit { code }),
        }
    }
}

struct EmitSink<R: tauri::Runtime>(tauri::AppHandle<R>);

impl<R: tauri::Runtime> TerminalSink for EmitSink<R> {
    fn data(&self, id: &str, bytes: &[u8]) {
        use tauri::Emitter;
        let _ = self.0.emit(EV_TERMINAL, TerminalEvent::data(id, bytes));
    }
    fn exit(&self, id: &str, code: Option<i32>) {
        use tauri::Emitter;
        log::info!("terminal {id}: ended ({code:?})");
        let _ = self.0.emit(EV_TERMINAL, TerminalEvent::exit(id, code));
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OpenResult {
    terminal_id: String,
}

/// Opens a shell on `target` in `cwd`. Resolves once ssh is started (not
/// logged in); prompts and errors then show up in the output, and the end in
/// an `exit` event.
#[tauri::command]
pub(crate) async fn terminal_open<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: tauri::State<'_, crate::AppState>,
    terminals: tauri::State<'_, Terminals>,
    target: String,
    cwd: String,
    cols: u16,
    rows: u16,
) -> Result<OpenResult, String> {
    use tauri::Manager;
    let id = uuid::Uuid::new_v4().to_string();
    let local = crate::local::is_local_target(&target);
    // A shell on this computer needs no ssh prompts.
    let askpass_server = if local { None } else { state.askpass(&app) };
    let askpass = match &askpass_server {
        Some(a) => Some((a.env().map_err(|e| e.to_string())?, a.register_attempt(&id))),
        None => None,
    };
    let opts = OpenOptions {
        target,
        cwd,
        cols,
        rows,
        askpass,
        extra_ssh_args: state.opts.extra_ssh_args.clone(),
        ssh_path: None,
    };
    let sink: Arc<dyn TerminalSink> = Arc::new(EmitSink(app.clone()));
    let handle = app.clone();
    let end_id = id.clone();
    let on_end: Box<dyn FnOnce() + Send> = Box::new(move || {
        if let Some(a) = &askpass_server {
            a.abandon_session(&end_id);
        }
        if let Some(t) = handle.try_state::<Terminals>() {
            lock(&t.0).remove(&end_id);
        }
    });
    let spawn_id = id.clone();
    let term = tauri::async_runtime::spawn_blocking(move || {
        let cmd = if local {
            local_command(&opts.cwd)?
        } else {
            ssh_command(&spawn_id, &opts)?
        };
        Terminal::spawn(spawn_id, cmd, opts.cols, opts.rows, sink, on_end)
    })
    .await
    .map_err(|e| e.to_string())?
    .inspect_err(|e| log::warn!("terminal: could not open: {}", e.replace('\n', " | ")))?;
    log::info!("terminal {id}: opened");
    lock(&terminals.0).insert(id.clone(), term.clone());
    if term.is_closed() {
        // Ended before it was registered: on_end found nothing to remove.
        lock(&terminals.0).remove(&id);
    }
    Ok(OpenResult { terminal_id: id })
}

/// `data` is base64. Not async: runs in call order, and only queues the bytes.
#[tauri::command]
pub(crate) fn terminal_write(
    terminals: tauri::State<'_, Terminals>,
    terminal_id: String,
    data: String,
) -> Result<(), String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.as_bytes())
        .map_err(|e| e.to_string())?;
    if bytes.len() > MAX_WRITE {
        return Err("terminal_write: too much data at once".into());
    }
    terminals
        .get(&terminal_id)
        .ok_or_else(msg_terminal_closed)?
        .write(bytes)
}

#[tauri::command]
pub(crate) fn terminal_resize(
    terminals: tauri::State<'_, Terminals>,
    terminal_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    terminals
        .get(&terminal_id)
        .ok_or_else(msg_terminal_closed)?
        .resize(cols, rows)
}

/// Idempotent. The `exit` event follows for a terminal that was open.
#[tauri::command]
pub(crate) fn terminal_close(terminals: tauri::State<'_, Terminals>, terminal_id: String) {
    let t = lock(&terminals.0).remove(&terminal_id);
    if let Some(t) = t {
        log::info!("terminal {terminal_id}: close");
        t.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_command_rejects_bad_paths_and_falls_back_to_home() {
        assert!(local_command("C:\\repo\nx").is_err());
        assert!(local_command("").is_ok());
        // a folder that does not exist: still a shell, in the home folder
        assert!(local_command("/no/such/folder/for/ratatosk").is_ok());
    }

    #[test]
    fn plain_paths_stay_readable() {
        assert_eq!(
            remote_command("/home/dev/repo").unwrap(),
            "sh -c 'cd -- \"/home/dev/repo\"; exec \"${SHELL:-/bin/sh}\" -l'"
        );
        assert_eq!(
            remote_command("").unwrap(),
            "sh -c 'exec \"${SHELL:-/bin/sh}\" -l'"
        );
        assert_eq!(
            remote_command("~").unwrap(),
            "sh -c 'cd -- \"$HOME\"; exec \"${SHELL:-/bin/sh}\" -l'"
        );
        assert_eq!(
            remote_command("~/src/my repo").unwrap(),
            "sh -c 'cd -- \"$HOME\"/\"src/my repo\"; exec \"${SHELL:-/bin/sh}\" -l'"
        );
    }

    #[test]
    fn special_characters_are_octal_escaped() {
        let c = remote_command("/srv/it's $(rm -rf ~) `x` \"q\" \\ %d 한글").unwrap();
        let inner = c
            .strip_prefix("sh -c '")
            .and_then(|s| s.strip_suffix('\''))
            .unwrap();
        assert!(!inner.contains('\''), "{inner}");
        assert!(!inner.contains('`'), "{inner}");
        assert!(!inner.contains("$(rm"), "{inner}");
        assert!(!inner.contains('%'), "{inner}");
        assert!(inner.contains("\\047"), "{inner}"); // '
        assert!(inner.contains("\\352\\270\\200"), "{inner}"); // 글 in UTF-8
    }

    #[test]
    fn control_characters_are_refused() {
        assert!(remote_command("/a\nb").is_err());
        assert!(remote_command("/a\rb").is_err());
        assert!(remote_command("/a\0b").is_err());
    }

    /// The command really lands in the folder, run through sh as sshd would
    /// (`$SHELL -c <command>`), for names that need every kind of escaping.
    #[test]
    #[cfg(unix)]
    fn remote_command_enters_the_folder_in_sh() {
        let base = std::env::temp_dir().join(format!("ratatosk-term-{}", uuid::Uuid::new_v4()));
        for name in [
            "plain",
            "with space",
            "it's",
            "$(echo no)",
            "back\\slash",
            "per%cent",
            "한글 폴더",
            "-dash",
            "\"dq\"",
        ] {
            let dir = base.join(name);
            std::fs::create_dir_all(&dir).unwrap();
            let cmd = remote_command(dir.to_str().unwrap()).unwrap();
            // Replace the shell with pwd to see where it ended up.
            let cmd = cmd.replace("exec \"${SHELL:-/bin/sh}\" -l", "pwd -P");
            let out = std::process::Command::new("sh")
                .arg("-c")
                .arg(&cmd)
                .output()
                .unwrap();
            let got = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let want = dir.canonicalize().unwrap();
            assert_eq!(got, want.to_str().unwrap(), "{name}: {cmd}");
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn event_json_shape() {
        let d = serde_json::to_value(TerminalEvent::data("t1", b"hi\xff")).unwrap();
        assert_eq!(d, serde_json::json!({"terminalId": "t1", "data": "aGn/"}));
        let e = serde_json::to_value(TerminalEvent::exit("t1", Some(3))).unwrap();
        assert_eq!(
            e,
            serde_json::json!({"terminalId": "t1", "exit": {"code": 3}})
        );
        let k = serde_json::to_value(TerminalEvent::exit("t1", None)).unwrap();
        assert_eq!(
            k,
            serde_json::json!({"terminalId": "t1", "exit": {"code": null}})
        );
    }

    #[derive(Default)]
    struct Collect {
        out: Mutex<Vec<u8>>,
        exit: Mutex<Option<Option<i32>>>,
        batches: Mutex<usize>,
    }

    impl TerminalSink for Collect {
        fn data(&self, _id: &str, bytes: &[u8]) {
            lock(&self.out).extend_from_slice(bytes);
            *lock(&self.batches) += 1;
        }
        fn exit(&self, _id: &str, code: Option<i32>) {
            *lock(&self.exit) = Some(code);
        }
    }

    impl Collect {
        fn wait_for(&self, what: &str, timeout: Duration) -> bool {
            let end = Instant::now() + timeout;
            while Instant::now() < end {
                if String::from_utf8_lossy(&lock(&self.out)).contains(what) {
                    return true;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            false
        }
        fn wait_exit(&self, timeout: Duration) -> Option<Option<i32>> {
            let end = Instant::now() + timeout;
            while Instant::now() < end {
                if let Some(c) = *lock(&self.exit) {
                    return Some(c);
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            None
        }
    }

    /// An interactive local shell standing in for ssh.
    fn shell() -> CommandBuilder {
        if cfg!(windows) {
            let mut c = CommandBuilder::new("cmd.exe");
            c.arg("/q");
            c
        } else {
            let mut c = CommandBuilder::new("sh");
            c.env("PS1", "$ ");
            c
        }
    }

    fn start(cmd: CommandBuilder) -> (Arc<Terminal>, Arc<Collect>, Arc<AtomicBool>) {
        let sink = Arc::new(Collect::default());
        let ended = Arc::new(AtomicBool::new(false));
        let e = ended.clone();
        let t = Terminal::spawn(
            "t".into(),
            cmd,
            80,
            24,
            sink.clone(),
            Box::new(move || e.store(true, Ordering::SeqCst)),
        )
        .unwrap();
        (t, sink, ended)
    }

    #[test]
    fn write_echo_resize_and_exit() {
        let (t, sink, ended) = start(shell());
        t.write(b"echo ratatosk-$((40+2))\r".to_vec()).unwrap();
        if cfg!(windows) {
            // cmd has no $((…)); it echoes the text as is.
            assert!(sink.wait_for("ratatosk-$((40+2))", Duration::from_secs(10)));
        } else {
            assert!(sink.wait_for("ratatosk-42", Duration::from_secs(10)));
        }
        t.resize(120, 40).unwrap();
        t.write(b"exit 3\r".to_vec()).unwrap();
        assert_eq!(sink.wait_exit(Duration::from_secs(10)), Some(Some(3)));
        assert!(t.is_closed());
        let end = Instant::now() + Duration::from_secs(2);
        while !ended.load(Ordering::SeqCst) && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(ended.load(Ordering::SeqCst), "on_end ran");
        assert!(t.write(b"x".to_vec()).is_err());
        assert!(t.resize(80, 24).is_err());
    }

    #[test]
    fn close_kills_the_shell() {
        let (t, sink, _) = start(shell());
        std::thread::sleep(Duration::from_millis(300));
        t.close();
        assert_eq!(sink.wait_exit(Duration::from_secs(10)), Some(None));
        t.close(); // idempotent
    }

    #[test]
    fn output_is_batched() {
        let mut cmd = if cfg!(windows) {
            let mut c = CommandBuilder::new("cmd.exe");
            c.args(["/c", "for /l %i in (1,1,300) do @echo line-%i"]);
            c
        } else {
            let mut c = CommandBuilder::new("sh");
            c.args([
                "-c",
                "i=0; while [ $i -lt 300 ]; do i=$((i+1)); echo line-$i; done",
            ]);
            c
        };
        cmd.env("TERM", "xterm-256color");
        let (_t, sink, _) = start(cmd);
        let ex = sink.wait_exit(Duration::from_secs(20));
        assert_eq!(ex, Some(Some(0)));
        assert!(sink.wait_for("line-300", Duration::from_secs(1)));
        let batches = *lock(&sink.batches);
        assert!(batches < 300, "{batches} batches for 300 lines");
    }
}
