//! `ratatosk serve`: the server half of Ratatosk. Speaks the Ratatosk protocol
//! (`ratatosk-protocol`) over stdin/stdout and nothing else: no sockets, no
//! files written outside the repository.
//!
//! The `ratatosk` binary is a thin `main` around [`run_cli`]; the desktop app
//! links this crate too and answers the same subcommands from its own exe, which
//! is how repositories on this computer are served.

pub mod bisect;
mod code_search;
mod diff;
mod flow;
mod fsops;
mod git;
mod graph;
mod inspect;
mod lfs;
mod ops;
mod patch;
mod rebase_i;
mod rebase_merges;
mod reflog;
mod repo;
mod server;
mod sign;
mod status;
mod store;
mod submodule;
mod undo;
mod watch;
mod worktree;
mod write_file;

use std::io::{BufReader, BufWriter, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use ratatosk_protocol::{
    read_frame, write_frame, ClientMsg, ErrorCode, FrameError, RpcError, RpcResult, ServerMsg,
    PROTOCOL_VERSION,
};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Diagnostics go to stderr only when `RATATOSK_LOG=1`: stdout carries frames,
/// and over ssh stderr ends up in the app's log.
pub fn log_enabled() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    *ON.get_or_init(|| std::env::var("RATATOSK_LOG").is_ok_and(|v| v == "1"))
}

#[macro_export]
macro_rules! log {
    ($($t:tt)*) => {
        if $crate::log_enabled() {
            eprintln!("[ratatosk {}] {}", std::process::id(), format!($($t)*));
        }
    };
}

const USAGE: &str = "usage: ratatosk serve      speak the Ratatosk protocol on stdin/stdout
       ratatosk --version";

/// The subcommands this crate answers: `serve`, `--version`, `--help` and the
/// rebase editors git calls back into.
pub fn is_cli_command(args: &[String]) -> bool {
    match args.first().map(String::as_str) {
        Some("serve") => args.len() == 1,
        Some("--version" | "-V" | "version" | "--help" | "-h" | "help") => true,
        Some("__rebase-todo" | "__rebase-editor" | "__rebase-capture") => args.len() == 3,
        _ => false,
    }
}

/// Runs a subcommand (`args` without the program name). `None`: not a server
/// subcommand, nothing was done. `serve` never returns (it exits the process).
pub fn run_cli(args: &[String]) -> Option<i32> {
    if !is_cli_command(args) {
        return None;
    }
    match args.first().map(String::as_str) {
        Some("serve") => serve(),
        Some("--version" | "-V" | "version") => {
            println!("ratatosk {VERSION} (protocol {PROTOCOL_VERSION})")
        }
        Some("--help" | "-h" | "help") => println!("{USAGE}"),
        // git runs these as its editors during an interactive rebase
        Some(which @ ("__rebase-todo" | "__rebase-editor")) => {
            let (dir, file) = (
                std::path::Path::new(&args[1]),
                std::path::Path::new(&args[2]),
            );
            let r = if which == "__rebase-todo" {
                rebase_i::todo_editor(dir, file)
            } else {
                rebase_i::message_editor(dir, file)
            };
            if let Err(e) = r {
                eprintln!("ratatosk: {e}");
                return Some(1);
            }
        }
        // git runs this as its sequence editor while a rebase plan is made
        Some("__rebase-capture") => {
            let r = rebase_merges::capture_editor(
                std::path::Path::new(&args[1]),
                std::path::Path::new(&args[2]),
            );
            if let Err(e) = r {
                eprintln!("ratatosk: {e}");
                return Some(1);
            }
        }
        _ => return None,
    }
    Some(0)
}

/// The usage text, for a binary that got no subcommand it knows.
pub fn usage() -> &'static str {
    USAGE
}

/// Encodes a message, replacing a response too large for one frame by an error
/// so the client is not left waiting.
fn encode(msg: &ServerMsg) -> Option<Vec<u8>> {
    let mut buf = Vec::new();
    match write_frame(&mut buf, msg) {
        Ok(()) => Some(buf),
        Err(FrameError::TooLarge(n)) => {
            let ServerMsg::Response { id, .. } = msg else {
                log!("dropping oversized {n}-byte message");
                return None;
            };
            let err = ServerMsg::Response {
                id: *id,
                result: RpcResult::Err {
                    error: RpcError {
                        code: ErrorCode::Internal,
                        message: format!("response too large ({n} bytes); narrow the request"),
                    },
                },
            };
            buf.clear();
            write_frame(&mut buf, &err).ok().map(|_| buf)
        }
        Err(e) => {
            log!("cannot encode message: {e}");
            None
        }
    }
}

/// How long the server waits for a client frame before it assumes the
/// connection is gone. The app pings every 10 s; a dropped network otherwise
/// leaves the server (and its locks) around until TCP keepalive gives up,
/// about two hours. `RATATOSK_IDLE_TIMEOUT` (seconds, `0` = never) overrides.
const IDLE_TIMEOUT: Duration = Duration::from_secs(60);

fn idle_timeout() -> Option<Duration> {
    let t = match std::env::var("RATATOSK_IDLE_TIMEOUT") {
        Ok(v) => match v.trim().parse::<f64>() {
            Ok(secs) if secs.is_finite() && secs >= 0.0 => Duration::from_secs_f64(secs),
            _ => IDLE_TIMEOUT,
        },
        Err(_) => IDLE_TIMEOUT,
    };
    (!t.is_zero()).then_some(t)
}

/// Exits like a stdin EOF (children stopped, so git drops its lock files)
/// once no frame arrived for `timeout`. `last` holds milliseconds since
/// `start` of the last frame.
fn watch_idle(timeout: Duration, start: Instant, last: Arc<AtomicU64>, procs: git::Procs) {
    std::thread::Builder::new()
        .name("idle".into())
        .spawn(move || loop {
            let since = start.elapsed() - Duration::from_millis(last.load(Ordering::Relaxed));
            if since >= timeout {
                log!("no client frame for {since:?}, exiting");
                procs.kill_all();
                std::process::exit(0);
            }
            let nap = (timeout - since).min(Duration::from_secs(1));
            let before = Instant::now();
            std::thread::sleep(nap);
            // Slept far longer than asked: the whole process was stopped
            // (SIGSTOP, a paused VM). The app's pings from that time are still
            // unread in stdin, so let the reader catch up before judging.
            if before.elapsed() > nap + SUSPEND_GAP {
                std::thread::sleep(SUSPEND_GAP);
            }
        })
        .expect("spawn idle watch");
}

/// How much longer than planned the idle watch may sleep before it assumes
/// the process was suspended, and how long it then waits for the reader.
const SUSPEND_GAP: Duration = Duration::from_secs(2);

fn serve() -> ! {
    let (tx, rx) = crossbeam_channel::unbounded::<ServerMsg>();
    let procs = git::Procs::default();
    let start = Instant::now();
    let last_frame = Arc::new(AtomicU64::new(0));
    if let Some(t) = idle_timeout() {
        watch_idle(t, start, last_frame.clone(), procs.clone());
    }
    let writer_procs = procs.clone();

    // One writer owns stdout, so frames never interleave.
    let writer = std::thread::Builder::new()
        .name("writer".into())
        .spawn(move || {
            let mut out = BufWriter::new(std::io::stdout().lock());
            for msg in rx {
                let Some(bytes) = encode(&msg) else { continue };
                if out.write_all(&bytes).and_then(|_| out.flush()).is_err() {
                    // the app is gone: stop running git too, then leave
                    writer_procs.kill_all();
                    std::process::exit(0);
                }
            }
        })
        .expect("spawn writer");

    let _ = tx.send(ServerMsg::Hello {
        server_version: VERSION.to_string(),
        protocol: PROTOCOL_VERSION,
        pid: std::process::id(),
        arch: std::env::consts::ARCH.to_string(),
        features: ratatosk_protocol::features(),
    });

    let srv = server::Server::new(tx.clone(), procs);
    let mut stdin = BufReader::new(std::io::stdin().lock());
    loop {
        // Decoded in two steps so a request we cannot understand (say, from a
        // newer app) still gets an error answer under its id.
        let frame = read_frame::<_, serde_json::Value>(&mut stdin);
        last_frame.store(start.elapsed().as_millis() as u64, Ordering::Relaxed);
        let msg = match frame {
            Ok(Some(v)) => match serde_json::from_value::<ClientMsg>(v.clone()) {
                Ok(m) => Ok(Some(m)),
                Err(e) => {
                    log!("undecodable frame: {e}");
                    if let Some(id) = v.get("id").and_then(|i| i.as_u64()) {
                        srv.respond(
                            id,
                            Err(RpcError {
                                code: ErrorCode::BadRequest,
                                message: format!("cannot decode request\n{e}"),
                            }),
                        );
                    }
                    continue;
                }
            },
            other => other.map(|_| None),
        };
        match msg {
            Ok(Some(ClientMsg::Request { id, req })) => {
                log!("request {id}: {req:?}");
                let srv = srv.clone();
                std::thread::spawn(move || {
                    let started = std::time::Instant::now();
                    let result = srv.handle(id, req);
                    log!(
                        "request {id} done in {:?}{}",
                        started.elapsed(),
                        if result.is_err() { " (error)" } else { "" }
                    );
                    srv.respond(id, result);
                });
            }
            Ok(Some(ClientMsg::Cancel { id })) => {
                srv.procs.cancel(id);
            }
            Ok(None) => break,
            Err(FrameError::Json(e)) => {
                // The frame was consumed whole, so the stream is still in sync.
                log!("ignoring undecodable frame: {e}");
            }
            Err(e) => {
                log!("input error, exiting: {e}");
                break;
            }
        }
    }
    srv.procs.kill_all();
    drop(srv);
    drop(tx);
    let _ = writer;
    std::process::exit(0);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn a(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn only_server_subcommands_are_taken() {
        assert!(is_cli_command(&a(&["serve"])));
        assert!(is_cli_command(&a(&["--version"])));
        assert!(is_cli_command(&a(&["__rebase-todo", "dir", "file"])));
        assert!(is_cli_command(&a(&["__rebase-capture", "dir", "file"])));
        assert!(!is_cli_command(&a(&["serve", "extra"])));
        assert!(!is_cli_command(&a(&["__rebase-editor", "dir"])));
        assert!(!is_cli_command(&a(&[])));
        assert!(!is_cli_command(&a(&["C:/work/repo"])));
        // anything else is left to the caller (the app starts its window)
        assert_eq!(run_cli(&a(&["not-a-command"])), None);
        assert_eq!(run_cli(&a(&[])), None);
    }

    #[test]
    fn help_and_version_succeed_without_serving() {
        assert_eq!(run_cli(&a(&["--version"])), Some(0));
        assert_eq!(run_cli(&a(&["help"])), Some(0));
        // a rebase editor with a missing state dir fails with a code, not a panic
        assert_eq!(
            run_cli(&a(&["__rebase-todo", "no-such-dir", "no-such-file"])),
            Some(1)
        );
    }
}
