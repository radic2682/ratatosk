//! Running the system `git`.
//!
//! Every invocation gets a null stdin (our stdin carries protocol frames and a
//! child must never read it), piped output, and an environment that keeps git
//! from waiting on a terminal, an editor or a pager that nobody can answer.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use ratatosk_protocol::{ErrorCode, RpcError};

use crate::log;

pub struct Output {
    pub status: ExitStatus,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

impl Output {
    pub fn ok(&self) -> bool {
        self.status.success()
    }

    /// stderr (or stdout when stderr is empty), trimmed, for error messages.
    pub fn message(&self) -> String {
        let pick = if self.stderr.iter().any(|b| !b.is_ascii_whitespace()) {
            &self.stderr
        } else {
            &self.stdout
        };
        String::from_utf8_lossy(pick).trim().to_string()
    }

    pub fn into_result(self, what: &str) -> Result<Output, RpcError> {
        if self.ok() {
            Ok(self)
        } else {
            Err(git_failed(what, &self))
        }
    }
}

pub fn git_failed(what: &str, out: &Output) -> RpcError {
    // First line: short English summary (the app shows its own text per
    // ErrorCode); after the newline: git's own output, verbatim, for details.
    let detail = out.message();
    let message = if detail.is_empty() {
        format!("git {what} failed ({})", out.status)
    } else {
        format!("git {what} failed\n{detail}")
    };
    RpcError {
        code: ErrorCode::GitFailed,
        message,
    }
}

/// Windows: starts the child without a console window (the app is a GUI process,
/// so a console child would flash one). Elsewhere it does nothing.
pub fn no_window(c: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        c.creation_flags(CREATE_NO_WINDOW);
    }
    c
}

/// A `git` command for the repository at `root`.
pub fn cmd(root: &Path) -> Command {
    let mut c = Command::new("git");
    no_window(&mut c);
    c.current_dir(root)
        .arg("-c")
        .arg("core.quotepath=off")
        .arg("-c")
        .arg("color.ui=never")
        .env("LC_ALL", "C")
        .env("LANGUAGE", "C")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_EDITOR", "true")
        .env("GIT_SEQUENCE_EDITOR", "true")
        .env("GIT_MERGE_AUTOEDIT", "no")
        .env("GIT_PAGER", "cat")
        .env("PAGER", "cat")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_LITERAL_PATHSPECS")
        .env_remove("GIT_GLOB_PATHSPECS")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    c
}

/// A pathspec that matches `path` exactly, so names from the UI are never
/// read as globs or magic. (The global GIT_LITERAL_PATHSPECS would do the
/// same but breaks commands that use pathspecs internally, like `stash -u`.)
pub fn lit(path: &str) -> String {
    format!(":(literal){path}")
}

pub fn lits(paths: &[String]) -> Vec<String> {
    paths.iter().map(|p| lit(p)).collect()
}

/// The first git whose add, checkout and reset read pathspecs from stdin.
pub const PATHS_ON_STDIN: (u32, u32) = (2, 25);
/// The same for stash and rm.
pub const STASH_PATHS_ON_STDIN: (u32, u32) = (2, 26);

/// Bytes of paths given to one command: Windows caps a command line at 32 KB.
const MAX_PATH_ARGS: usize = 24_000;

/// `paths` in runs that fit on a command line.
fn path_batches(paths: &[String]) -> Vec<&[String]> {
    let mut out = Vec::new();
    let (mut start, mut size) = (0, 0);
    for (i, p) in paths.iter().enumerate() {
        // the literal prefix, quotes and a space
        let len = p.len() + 13;
        if size + len > MAX_PATH_ARGS && i > start {
            out.push(&paths[start..i]);
            (start, size) = (i, 0);
        }
        size += len;
    }
    if start < paths.len() {
        out.push(&paths[start..]);
    }
    out
}

/// `git stash` hands its paths on to other gits on their command lines, even
/// when it got them on stdin. On Windows that fails when they are too long,
/// after the stash was made and before the work tree was cleaned.
pub fn too_long_for_git(paths: &[String]) -> bool {
    cfg!(windows) && path_batches(paths).len() > 1
}

/// Makes a git that talks to a remote fail instead of asking for a password,
/// a passphrase or a host key: nobody asked for a background fetch.
pub fn never_ask(root: &Path, c: &mut Command) {
    // an empty GIT_ASKPASS also turns off core.askPass and SSH_ASKPASS for git
    c.env("GIT_ASKPASS", "")
        .env("GCM_INTERACTIVE", "never")
        // for an ssh that BatchMode cannot be given to: a path that never
        // exists. A bare name could be found in the repository on Windows.
        .env("SSH_ASKPASS", no_program())
        .env("SSH_ASKPASS_REQUIRE", "force");
    let var = |k: &str| std::env::var(k).ok().filter(|v| !v.trim().is_empty());
    let own = var("GIT_SSH_COMMAND").or_else(|| {
        let out = run(read_cmd(root).args(["config", "core.sshCommand"])).ok()?;
        let v = String::from_utf8_lossy(&out.stdout).trim().to_string();
        (out.ok() && !v.is_empty()).then_some(v)
    });
    let quoted = |p: String| format!("'{}'", p.replace('\'', r"'\''"));
    let own = own.or_else(|| var("GIT_SSH").map(quoted));
    if let Some(quiet) = quiet_ssh(own.as_deref().unwrap_or("ssh")) {
        c.env("GIT_SSH_COMMAND", quiet);
    }
}

fn no_program() -> PathBuf {
    std::env::current_exe().unwrap_or_default().join("none")
}

/// `command` with the option that keeps it from asking; None for a program
/// that is not known to have one.
fn quiet_ssh(command: &str) -> Option<String> {
    let command = command.trim();
    let program = match command.chars().next()? {
        q @ ('"' | '\'') => command[1..].split(q).next()?,
        _ => command.split_whitespace().next()?,
    };
    let name = program.rsplit(['/', '\\']).next()?.to_ascii_lowercase();
    match name.strip_suffix(".exe").unwrap_or(&name) {
        "ssh" => Some(format!("{command} -o BatchMode=yes")),
        "plink" | "tortoiseplink" => Some(format!("{command} -batch")),
        _ => None,
    }
}

/// Gives `c` its paths on stdin, for a git that supports that; run it with
/// [`run_with_input`] and the returned text.
pub fn paths_on_stdin(c: &mut Command, paths: &[String]) -> Vec<u8> {
    c.args(["--pathspec-from-file=-", "--pathspec-file-nul"]);
    lits(paths).join("\0").into_bytes()
}

/// Runs `git <args> -- <paths>` for any number of paths: once, with the paths
/// on stdin, when git is at least `stdin_since`, else in batches that stop at
/// the first failure. `c` makes the command. Returns every run's output.
pub fn run_paths(
    c: impl Fn() -> Command,
    args: &[&str],
    paths: &[String],
    stdin_since: Option<(u32, u32)>,
    ok: impl Fn(&Output) -> bool,
) -> Result<Vec<Output>, RpcError> {
    let what = args[0];
    if stdin_since.is_some_and(|v| version() >= v) {
        let mut c = c();
        c.args(args);
        let input = paths_on_stdin(&mut c, paths);
        let out = run_with_input(&mut c, Some(&input))?;
        return if ok(&out) {
            Ok(vec![out])
        } else {
            Err(git_failed(what, &out))
        };
    }
    let mut outs = Vec::new();
    for batch in path_batches(paths) {
        let mut c = c();
        let out = run(c.args(args).arg("--").args(lits(batch)))
            .and_then(|o| {
                if ok(&o) {
                    Ok(o)
                } else {
                    Err(git_failed(what, &o))
                }
            })
            .map_err(|e| partly_done(e, !outs.is_empty()))?;
        outs.push(out);
    }
    Ok(outs)
}

/// Says so when a request failed after changing some of its files.
pub fn partly_done(mut e: RpcError, partly: bool) -> RpcError {
    if partly {
        let (first, rest) = e.message.split_once('\n').unwrap_or((&e.message, ""));
        e.message = format!("{first}; some of the files were already changed\n{rest}");
    }
    e
}

/// Like [`cmd`], for read-only commands: they must not rewrite the index as a
/// side effect, or the watcher would report an index change for every status.
pub fn read_cmd(root: &Path) -> Command {
    let mut c = cmd(root);
    c.env("GIT_OPTIONAL_LOCKS", "0");
    c
}

fn cancelled_error() -> RpcError {
    RpcError {
        code: ErrorCode::Cancelled,
        message: "cancelled".into(),
    }
}

fn describe(c: &Command) -> String {
    c.get_args()
        .map(|a| a.to_string_lossy().into_owned())
        .filter(|a| a != "-c" && !a.contains('='))
        .collect::<Vec<_>>()
        .join(" ")
}

// ───────────────────────── child registry ─────────────────────────

/// Children by request id, so `Cancel` can stop every git a request started
/// (not only streaming ones: a commit hook can hang too) and shutdown can
/// reap them all.
#[derive(Default, Clone)]
pub struct Procs {
    inner: Arc<Mutex<ProcState>>,
}

#[derive(Default)]
struct ProcState {
    running: HashMap<u64, Vec<u32>>,
    /// Requests cancelled so far; a cancel can arrive before the request has
    /// started its git, which must then not start at all.
    cancelled: HashSet<u64>,
    shutting_down: bool,
}

thread_local! {
    /// The request the current thread works for, set by [`Procs::in_request`].
    static CURRENT: RefCell<Option<(u64, Procs)>> = const { RefCell::new(None) };
}

impl Procs {
    /// Runs `f` on behalf of request `id`: every git spawned inside is
    /// registered under that id.
    pub fn in_request<T>(&self, id: u64, f: impl FnOnce() -> T) -> T {
        CURRENT.with(|c| *c.borrow_mut() = Some((id, self.clone())));
        let r = f();
        CURRENT.with(|c| *c.borrow_mut() = None);
        self.inner.lock().unwrap().cancelled.remove(&id);
        r
    }

    pub fn cancel(&self, id: u64) {
        let pids = {
            let mut st = self.inner.lock().unwrap();
            // ids are never reused; bound the set against cancels for requests
            // that had already finished
            if st.cancelled.len() > 10_000 {
                st.cancelled.clear();
            }
            st.cancelled.insert(id);
            st.running.get(&id).cloned().unwrap_or_default()
        };
        for pid in pids {
            terminate(pid);
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(2));
                kill_hard(pid);
            });
        }
    }

    fn is_cancelled(&self, id: u64) -> bool {
        let st = self.inner.lock().unwrap();
        st.shutting_down || st.cancelled.contains(&id)
    }

    /// Stops every child: SIGTERM, a short grace period, then SIGKILL, all
    /// before returning (the process is about to exit, so no timer thread).
    pub fn kill_all(&self) {
        let pids: Vec<u32> = {
            let mut st = self.inner.lock().unwrap();
            st.shutting_down = true;
            st.running.values().flatten().copied().collect()
        };
        if pids.is_empty() {
            return;
        }
        for &pid in &pids {
            terminate(pid);
        }
        let deadline = Instant::now() + Duration::from_millis(500);
        while Instant::now() < deadline && !self.inner.lock().unwrap().running.is_empty() {
            std::thread::sleep(Duration::from_millis(20));
        }
        for pid in pids {
            kill_hard(pid);
        }
    }

    fn register(&self, id: u64, pid: u32) {
        self.inner
            .lock()
            .unwrap()
            .running
            .entry(id)
            .or_default()
            .push(pid);
    }

    fn unregister(&self, id: u64, pid: u32) {
        let mut st = self.inner.lock().unwrap();
        if let Some(v) = st.running.get_mut(&id) {
            v.retain(|&p| p != pid);
            if v.is_empty() {
                st.running.remove(&id);
            }
        }
    }
}

/// A spawned child, registered with the current request until dropped.
struct Spawned {
    child: Child,
    owner: Option<(u64, Procs)>,
}

impl Spawned {
    /// Turns a finished run into `Cancelled` when the request was cancelled.
    fn check_cancelled(&self) -> Result<(), RpcError> {
        match &self.owner {
            Some((id, procs)) if procs.is_cancelled(*id) => Err(cancelled_error()),
            _ => Ok(()),
        }
    }
}

impl Drop for Spawned {
    fn drop(&mut self) {
        if let Some((id, procs)) = &self.owner {
            procs.unregister(*id, self.child.id());
        }
    }
}

fn spawn(c: &mut Command) -> Result<Spawned, RpcError> {
    let owner = CURRENT.with(|cur| cur.borrow().clone());
    if let Some((id, procs)) = &owner {
        if procs.is_cancelled(*id) {
            return Err(cancelled_error());
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // Its own session (and so its own process group, so a kill also
        // reaches ssh, hooks and remote helpers that git started), without a
        // controlling terminal: nothing git starts (a signing program, ssh)
        // can ever block on a terminal prompt nobody sees.
        unsafe {
            c.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
        #[cfg(target_os = "linux")]
        unsafe {
            // If this server dies without cleaning up, the kernel stops git
            // too. Requests wait for their children on the spawning thread,
            // so the thread-based trigger cannot fire early.
            c.pre_exec(|| {
                libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM);
                Ok(())
            });
        }
    }
    let child = c.spawn().map_err(|e| {
        let message = if e.kind() == std::io::ErrorKind::NotFound {
            "git is not installed on the server (or not on PATH)".to_string()
        } else {
            format!("could not start git\n{e}")
        };
        RpcError {
            code: ErrorCode::Internal,
            message,
        }
    })?;
    if let Some((id, procs)) = &owner {
        procs.register(*id, child.id());
        // a cancel may have landed between the check above and registration
        if procs.is_cancelled(*id) {
            terminate(child.id());
        }
    }
    Ok(Spawned { child, owner })
}

#[cfg(unix)]
fn terminate(pid: u32) {
    unsafe {
        libc::kill(-(pid as i32), libc::SIGTERM);
    }
}

#[cfg(unix)]
fn kill_hard(pid: u32) {
    unsafe {
        libc::kill(-(pid as i32), libc::SIGKILL);
    }
}

#[cfg(windows)]
fn terminate(pid: u32) {
    let mut c = Command::new("taskkill");
    no_window(&mut c);
    let _ = c
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(windows)]
fn kill_hard(pid: u32) {
    terminate(pid)
}

#[cfg(not(any(unix, windows)))]
fn terminate(_pid: u32) {}

#[cfg(not(any(unix, windows)))]
fn kill_hard(_pid: u32) {}

// ───────────────────────── running ─────────────────────────

/// Runs to completion and captures output, whatever the exit code.
pub fn run(c: &mut Command) -> Result<Output, RpcError> {
    run_with_input(c, None)
}

/// Like [`run`], feeding `input` on stdin.
pub fn run_with_input(c: &mut Command, input: Option<&[u8]>) -> Result<Output, RpcError> {
    run_full(c, input, None)
}

/// Like [`run_with_input`], killing git after `limit` (hooks or a signing
/// program waiting for input that never comes).
pub fn run_with_timeout(
    c: &mut Command,
    input: Option<&[u8]>,
    limit: Duration,
) -> Result<Output, RpcError> {
    run_full(c, input, Some(limit))
}

fn run_full(
    c: &mut Command,
    input: Option<&[u8]>,
    limit: Option<Duration>,
) -> Result<Output, RpcError> {
    let (out, timed_out) = run_timed(c, input, limit)?;
    if timed_out {
        return Err(RpcError {
            code: ErrorCode::GitFailed,
            message: format!(
                "git timed out after {} s\n{}",
                limit.unwrap_or_default().as_secs(),
                String::from_utf8_lossy(&out.stderr).trim()
            ),
        });
    }
    Ok(out)
}

/// Like [`run_with_timeout`], but a git that ran out of time is not an error:
/// answers what it printed until then, and `true`.
pub fn run_partial(
    c: &mut Command,
    input: Option<&[u8]>,
    limit: Duration,
) -> Result<(Output, bool), RpcError> {
    run_timed(c, input, Some(limit))
}

fn run_timed(
    c: &mut Command,
    input: Option<&[u8]>,
    limit: Option<Duration>,
) -> Result<(Output, bool), RpcError> {
    let started = Instant::now();
    if input.is_some() {
        c.stdin(Stdio::piped());
    }
    let mut sp = spawn(c)?;
    if let Some(data) = input {
        let mut stdin = sp.child.stdin.take().expect("stdin piped");
        let data = data.to_vec();
        // A separate thread so a child that writes a lot before reading
        // stdin cannot deadlock against us.
        std::thread::spawn(move || {
            let _ = stdin.write_all(&data);
        });
    }
    let timed_out = Arc::new(AtomicBool::new(false));
    let (done_tx, done_rx) = mpsc::channel::<()>();
    if let Some(limit) = limit {
        let pid = sp.child.id();
        let flag = timed_out.clone();
        std::thread::spawn(move || {
            if done_rx.recv_timeout(limit) == Err(mpsc::RecvTimeoutError::Timeout) {
                flag.store(true, Ordering::SeqCst);
                terminate(pid);
                std::thread::sleep(Duration::from_secs(2));
                kill_hard(pid);
            }
        });
    }
    let mut stdout = sp.child.stdout.take().expect("stdout piped");
    let out_thread = std::thread::spawn(move || {
        let mut v = Vec::new();
        let _ = stdout.read_to_end(&mut v);
        v
    });
    let mut stderr = Vec::new();
    if let Some(mut e) = sp.child.stderr.take() {
        let _ = e.read_to_end(&mut stderr);
    }
    let status = sp
        .child
        .wait()
        .map_err(|e| internal(format!("waiting for git\n{e}")))?;
    let _ = done_tx.send(());
    let stdout = out_thread.join().unwrap_or_default();
    log!(
        "git {} -> {} in {:?}",
        describe(c),
        status,
        started.elapsed()
    );
    sp.check_cancelled()?;
    let out = Output {
        status,
        stdout,
        stderr,
    };
    Ok((out, timed_out.load(Ordering::SeqCst)))
}

/// Runs and reads at most `max` bytes of stdout, stopping git after that.
/// Returns the bytes and whether there was more.
pub fn run_capped(c: &mut Command, max: usize) -> Result<(Output, bool), RpcError> {
    run_capped_input(c, None, max)
}

/// Like [`run_capped`], feeding `input` on stdin.
pub fn run_capped_input(
    c: &mut Command,
    input: Option<&[u8]>,
    max: usize,
) -> Result<(Output, bool), RpcError> {
    if input.is_some() {
        c.stdin(Stdio::piped());
    }
    let mut sp = spawn(c)?;
    if let Some(data) = input {
        let mut stdin = sp.child.stdin.take().expect("stdin piped");
        let data = data.to_vec();
        std::thread::spawn(move || {
            let _ = stdin.write_all(&data);
        });
    }
    let mut stdout = sp.child.stdout.take().expect("stdout piped");
    let mut stderr_pipe = sp.child.stderr.take().expect("stderr piped");
    let err_thread = std::thread::spawn(move || {
        let mut v = Vec::new();
        let _ = stderr_pipe.read_to_end(&mut v);
        v
    });
    let mut buf = Vec::new();
    let mut more = false;
    let mut chunk = [0u8; 64 * 1024];
    loop {
        match stdout.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                let room = max.saturating_sub(buf.len());
                buf.extend_from_slice(&chunk[..n.min(room)]);
                if n > room {
                    more = true;
                    break;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    if more {
        drop(stdout);
        let _ = sp.child.kill();
    }
    let status = sp
        .child
        .wait()
        .map_err(|e| internal(format!("waiting for git\n{e}")))?;
    let stderr = err_thread.join().unwrap_or_default();
    sp.check_cancelled()?;
    Ok((
        Output {
            status,
            stdout: buf,
            stderr,
        },
        more,
    ))
}

/// Runs and fails with [`ErrorCode::GitFailed`] (git's stderr) on a non-zero exit.
pub fn run_ok(c: &mut Command, what: &str) -> Result<Output, RpcError> {
    run(c)?.into_result(what)
}

pub fn internal(message: impl Into<String>) -> RpcError {
    RpcError {
        code: ErrorCode::Internal,
        message: message.into(),
    }
}

/// The installed git's (major, minor), read once.
pub fn version() -> (u32, u32) {
    static V: OnceLock<(u32, u32)> = OnceLock::new();
    *V.get_or_init(|| {
        let mut c = Command::new("git");
        no_window(&mut c);
        let out = c
            .arg("--version")
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
            .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
            .unwrap_or_default();
        parse_version(&out)
    })
}

/// "git version 2.43.0" → (2, 43); unknown → (0, 0).
pub fn parse_version(s: &str) -> (u32, u32) {
    let v = s.split_whitespace().nth(2).unwrap_or("");
    let mut it = v.split('.').map(|p| {
        p.chars()
            .take_while(char::is_ascii_digit)
            .collect::<String>()
    });
    let major = it.next().and_then(|m| m.parse().ok()).unwrap_or(0);
    let minor = it.next().and_then(|m| m.parse().ok()).unwrap_or(0);
    (major, minor)
}

/// Splits git progress output into lines. Progress meters redraw with `\r`;
/// those redraws are rate-limited, but the last one before a real newline is
/// always delivered so the final numbers are never lost.
struct ProgressSplitter {
    buf: Vec<u8>,
    held: Option<String>,
    last_sent: Option<Instant>,
    interval: Duration,
}

impl ProgressSplitter {
    fn new(interval: Duration) -> Self {
        ProgressSplitter {
            buf: Vec::new(),
            held: None,
            last_sent: None,
            interval,
        }
    }

    fn feed(&mut self, data: &[u8], now: Instant, out: &mut Vec<String>) {
        for &b in data {
            match b {
                b'\n' => {
                    let line = self.take();
                    // "meter\r\n" ends the meter itself: deliver the held redraw
                    let line = if line.is_empty() {
                        self.held.take().unwrap_or_default()
                    } else {
                        line
                    };
                    self.held = None;
                    if !line.is_empty() {
                        out.push(line);
                        self.last_sent = Some(now);
                    }
                }
                b'\r' => {
                    let line = self.take();
                    if line.is_empty() {
                        continue;
                    }
                    let due = self
                        .last_sent
                        .is_none_or(|t| now.duration_since(t) >= self.interval);
                    if due {
                        out.push(line);
                        self.held = None;
                        self.last_sent = Some(now);
                    } else {
                        self.held = Some(line);
                    }
                }
                _ => self.buf.push(b),
            }
        }
    }

    fn take(&mut self) -> String {
        let s = String::from_utf8_lossy(&self.buf).trim_end().to_string();
        self.buf.clear();
        s
    }

    /// Anything left at EOF.
    fn finish(&mut self, out: &mut Vec<String>) {
        let rest = self.take();
        if !rest.is_empty() {
            out.push(rest);
        } else if let Some(h) = self.held.take() {
            out.push(h);
        }
    }
}

/// Runs a long git command, handing each stderr progress line to `progress`.
/// Like every git run inside [`Procs::in_request`], `Cancel` stops it.
pub fn run_streaming(
    c: &mut Command,
    mut progress: impl FnMut(String),
) -> Result<Output, RpcError> {
    let started = Instant::now();
    let mut sp = spawn(c)?;
    let mut stdout = sp.child.stdout.take().expect("stdout piped");
    let out_thread = std::thread::spawn(move || {
        let mut v = Vec::new();
        let _ = stdout.read_to_end(&mut v);
        v
    });
    let mut stderr_pipe = sp.child.stderr.take().expect("stderr piped");
    let mut splitter = ProgressSplitter::new(Duration::from_millis(100));
    // Full lines kept for the error message; meter redraws are dropped.
    let mut stderr_lines: Vec<String> = Vec::new();
    let mut chunk = [0u8; 8192];
    let mut lines = Vec::new();
    loop {
        let n = match stderr_pipe.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        splitter.feed(&chunk[..n], Instant::now(), &mut lines);
        for l in lines.drain(..) {
            remember(&mut stderr_lines, &l);
            progress(l);
        }
    }
    splitter.finish(&mut lines);
    for l in lines.drain(..) {
        remember(&mut stderr_lines, &l);
        progress(l);
    }
    let status = sp
        .child
        .wait()
        .map_err(|e| internal(format!("waiting for git\n{e}")))?;
    let stdout = out_thread.join().unwrap_or_default();
    log!(
        "git {} -> {} in {:?}",
        describe(c),
        status,
        started.elapsed()
    );
    sp.check_cancelled()?;
    let mut stderr = stderr_lines.join("\n").into_bytes();
    stderr.push(b'\n');
    Ok(Output {
        status,
        stdout,
        stderr,
    })
}

/// Keeps stderr lines for the error message, collapsing a meter's redraws
/// ("Receiving objects:  12% ..." followed by "... 13% ...") into the last one.
fn remember(lines: &mut Vec<String>, line: &str) {
    let phase = |s: &str| s.split_once(':').map(|(p, _)| p.to_string());
    if let (Some(prev), Some(p)) = (lines.last(), phase(line)) {
        if phase(prev).as_deref() == Some(p.as_str()) && line.contains('%') && prev.contains('%') {
            *lines.last_mut().unwrap() = line.to_string();
            return;
        }
    }
    lines.push(line.to_string());
    if lines.len() > 400 {
        lines.drain(..100);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splitter_rate_limits_redraws_but_keeps_last() {
        let t0 = Instant::now();
        let mut s = ProgressSplitter::new(Duration::from_millis(100));
        let mut out = Vec::new();
        s.feed(b"Counting: 1%\rCounting: 2%\rCounting: 3%\r", t0, &mut out);
        assert_eq!(out, vec!["Counting: 1%"]);
        s.feed(b"Counting: 100%, done.\n", t0, &mut out);
        assert_eq!(out, vec!["Counting: 1%", "Counting: 100%, done."]);
        s.feed(
            b"Receiving: 5%\r",
            t0 + Duration::from_millis(500),
            &mut out,
        );
        assert_eq!(out.last().unwrap(), "Receiving: 5%");
        s.feed(b"tail without newline", t0, &mut out);
        s.finish(&mut out);
        assert_eq!(out.last().unwrap(), "tail without newline");
    }

    #[test]
    fn splitter_flushes_held_line_at_eof() {
        let t0 = Instant::now();
        let mut s = ProgressSplitter::new(Duration::from_secs(10));
        let mut out = Vec::new();
        s.feed(b"a: 1%\ra: 2%\r", t0, &mut out);
        s.finish(&mut out);
        assert_eq!(out, vec!["a: 1%", "a: 2%"]);
    }

    #[test]
    fn path_batches_fit_a_command_line_and_keep_every_path() {
        assert!(path_batches(&[]).is_empty());
        let paths: Vec<String> = (0..3000).map(|i| format!("dir/file {i}.txt")).collect();
        let batches = path_batches(&paths);
        assert!(batches.len() > 1);
        assert!(batches.iter().all(|b| lits(b).join("\" \"").len() < 30_000));
        assert_eq!(batches.concat(), paths);
        let long = vec!["x".repeat(MAX_PATH_ARGS * 2), "y".into()];
        assert_eq!(path_batches(&long).len(), 2);
    }

    #[test]
    fn quiet_ssh_keeps_the_users_command() {
        let q = |c: &str| quiet_ssh(c);
        assert_eq!(q("ssh").unwrap(), "ssh -o BatchMode=yes");
        assert_eq!(
            q("/usr/bin/ssh -i ~/.ssh/work").unwrap(),
            "/usr/bin/ssh -i ~/.ssh/work -o BatchMode=yes"
        );
        assert_eq!(
            q(r#""C:/Program Files/OpenSSH/ssh.exe" -v"#).unwrap(),
            r#""C:/Program Files/OpenSSH/ssh.exe" -v -o BatchMode=yes"#
        );
        assert_eq!(
            q(r"'C:\Program Files\PuTTY\plink.exe'").unwrap(),
            r"'C:\Program Files\PuTTY\plink.exe' -batch"
        );
        assert_eq!(q("my-ssh-wrapper"), None);
        assert_eq!(q("SSH_AUTH_SOCK=/x ssh"), None);
        assert_eq!(q(""), None);
    }

    #[test]
    fn parses_git_versions() {
        assert_eq!(parse_version("git version 2.43.0"), (2, 43));
        assert_eq!(parse_version("git version 2.30.1.windows.1"), (2, 30));
        assert_eq!(parse_version("git version 1.8.3.1"), (1, 8));
        assert_eq!(parse_version(""), (0, 0));
        assert!(version() >= (2, 0), "a git is installed for the tests");
    }

    #[test]
    fn remember_collapses_meter_lines() {
        let mut v = Vec::new();
        remember(&mut v, "Receiving objects:  10% (1/10)");
        remember(&mut v, "Receiving objects: 100% (10/10), done.");
        remember(&mut v, "fatal: something broke");
        assert_eq!(
            v,
            vec![
                "Receiving objects: 100% (10/10), done.",
                "fatal: something broke"
            ]
        );
    }
}
