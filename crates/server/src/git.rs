//! Running the system `git`.
//!
//! Every invocation gets a null stdin (our stdin carries protocol frames and a
//! child must never read it), piped output, and an environment that keeps git
//! from waiting on a terminal, an editor or a pager that nobody can answer.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use strata_protocol::{ErrorCode, RpcError};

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

/// A `git` command for the repository at `root`.
pub fn cmd(root: &Path) -> Command {
    let mut c = Command::new("git");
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

/// Like [`cmd`], for read-only commands: they must not rewrite the index as a
/// side effect, or the watcher would report an index change for every status.
pub fn read_cmd(root: &Path) -> Command {
    let mut c = cmd(root);
    c.env("GIT_OPTIONAL_LOCKS", "0");
    c
}

fn spawn(c: &mut Command) -> Result<Child, RpcError> {
    c.spawn().map_err(|e| {
        let message = if e.kind() == std::io::ErrorKind::NotFound {
            "git is not installed on the server (or not on PATH)".to_string()
        } else {
            format!("could not start git: {e}")
        };
        RpcError {
            code: ErrorCode::Internal,
            message,
        }
    })
}

fn describe(c: &Command) -> String {
    c.get_args()
        .map(|a| a.to_string_lossy().into_owned())
        .filter(|a| a != "-c" && !a.starts_with("core.quotepath") && !a.starts_with("color.ui"))
        .collect::<Vec<_>>()
        .join(" ")
}

/// Runs to completion and captures output, whatever the exit code.
pub fn run(c: &mut Command) -> Result<Output, RpcError> {
    run_with_input(c, None)
}

/// Like [`run`], feeding `input` on stdin.
pub fn run_with_input(c: &mut Command, input: Option<&[u8]>) -> Result<Output, RpcError> {
    let started = Instant::now();
    if input.is_some() {
        c.stdin(Stdio::piped());
    }
    let mut child = spawn(c)?;
    if let Some(data) = input {
        let mut stdin = child.stdin.take().expect("stdin piped");
        let data = data.to_vec();
        // A separate thread so a child that writes a lot before reading
        // stdin cannot deadlock against us.
        std::thread::spawn(move || {
            let _ = stdin.write_all(&data);
        });
    }
    let out = child
        .wait_with_output()
        .map_err(|e| internal(format!("waiting for git: {e}")))?;
    log!(
        "git {} -> {} in {:?}",
        describe(c),
        out.status,
        started.elapsed()
    );
    Ok(Output {
        status: out.status,
        stdout: out.stdout,
        stderr: out.stderr,
    })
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

/// Running streaming children by request id, so `Cancel` can stop them and
/// shutdown can reap them.
#[derive(Default, Clone)]
pub struct Procs {
    inner: Arc<Mutex<HashMap<u64, Running>>>,
}

#[derive(Clone)]
struct Running {
    pid: u32,
    cancelled: Arc<AtomicBool>,
}

impl Procs {
    pub fn cancel(&self, id: u64) -> bool {
        let running = self.inner.lock().unwrap().get(&id).cloned();
        match running {
            Some(r) => {
                r.cancelled.store(true, Ordering::SeqCst);
                kill_tree(r.pid);
                true
            }
            None => false,
        }
    }

    pub fn kill_all(&self) {
        let all: Vec<Running> = self.inner.lock().unwrap().values().cloned().collect();
        for r in all {
            r.cancelled.store(true, Ordering::SeqCst);
            kill_tree(r.pid);
        }
    }
}

#[cfg(unix)]
fn kill_tree(pid: u32) {
    // The child leads its own process group (see `run_streaming`), so this
    // also stops ssh / remote helpers it started.
    unsafe {
        libc::kill(-(pid as i32), libc::SIGTERM);
    }
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(2));
        unsafe {
            libc::kill(-(pid as i32), libc::SIGKILL);
        }
    });
}

#[cfg(windows)]
fn kill_tree(pid: u32) {
    let _ = Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(not(any(unix, windows)))]
fn kill_tree(_pid: u32) {}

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
/// The process can be stopped with [`Procs::cancel`] using `id`.
pub fn run_streaming(
    c: &mut Command,
    id: u64,
    procs: &Procs,
    mut progress: impl FnMut(String),
) -> Result<Output, RpcError> {
    let started = Instant::now();
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        c.process_group(0);
    }
    let mut child = spawn(c)?;
    let cancelled = Arc::new(AtomicBool::new(false));
    procs.inner.lock().unwrap().insert(
        id,
        Running {
            pid: child.id(),
            cancelled: cancelled.clone(),
        },
    );
    struct Unregister<'a>(&'a Procs, u64);
    impl Drop for Unregister<'_> {
        fn drop(&mut self) {
            self.0.inner.lock().unwrap().remove(&self.1);
        }
    }
    let _guard = Unregister(procs, id);

    let mut stdout = child.stdout.take().expect("stdout piped");
    let out_thread = std::thread::spawn(move || {
        let mut v = Vec::new();
        let _ = stdout.read_to_end(&mut v);
        v
    });
    let mut stderr_pipe = child.stderr.take().expect("stderr piped");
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
    let status = child
        .wait()
        .map_err(|e| internal(format!("waiting for git: {e}")))?;
    let stdout = out_thread.join().unwrap_or_default();
    log!(
        "git {} -> {} in {:?}",
        describe(c),
        status,
        started.elapsed()
    );
    if cancelled.load(Ordering::SeqCst) {
        return Err(RpcError {
            code: ErrorCode::Cancelled,
            message: "cancelled".into(),
        });
    }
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
