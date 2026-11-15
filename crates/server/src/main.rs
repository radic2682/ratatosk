//! `strata serve`: the remote half of Strata. Speaks the Strata protocol
//! (`strata-protocol`) over stdin/stdout and nothing else: no sockets, no
//! files written outside the repository.

mod diff;
mod flow;
mod fsops;
mod git;
mod graph;
mod inspect;
mod lfs;
mod ops;
mod rebase_i;
mod rebase_merges;
mod repo;
mod server;
mod sign;
mod status;
mod submodule;
mod undo;
mod watch;
mod worktree;
mod write_file;

use std::io::{BufReader, BufWriter, Write};
use std::sync::OnceLock;

use strata_protocol::{
    read_frame, write_frame, ClientMsg, ErrorCode, FrameError, RpcError, RpcResult, ServerMsg,
    PROTOCOL_VERSION,
};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Diagnostics go to stderr only when `STRATA_LOG=1`: stdout carries frames,
/// and over ssh stderr ends up in the app's log.
pub fn log_enabled() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    *ON.get_or_init(|| std::env::var("STRATA_LOG").is_ok_and(|v| v == "1"))
}

#[macro_export]
macro_rules! log {
    ($($t:tt)*) => {
        if $crate::log_enabled() {
            eprintln!("[strata {}] {}", std::process::id(), format!($($t)*));
        }
    };
}

const USAGE: &str = "usage: strata serve      speak the Strata protocol on stdin/stdout
       strata --version";

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("serve") if args.len() == 1 => serve(),
        Some("--version" | "-V" | "version") => {
            println!("strata {VERSION} (protocol {PROTOCOL_VERSION})")
        }
        Some("--help" | "-h" | "help") => println!("{USAGE}"),
        // git runs these as its editors during an interactive rebase
        Some(which @ ("__rebase-todo" | "__rebase-editor")) if args.len() == 3 => {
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
                eprintln!("strata: {e}");
                std::process::exit(1);
            }
        }
        // git runs this as its sequence editor while a rebase plan is made
        Some("__rebase-capture") if args.len() == 3 => {
            let r = rebase_merges::capture_editor(
                std::path::Path::new(&args[1]),
                std::path::Path::new(&args[2]),
            );
            if let Err(e) = r {
                eprintln!("strata: {e}");
                std::process::exit(1);
            }
        }
        _ => {
            eprintln!("{USAGE}");
            std::process::exit(2);
        }
    }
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

fn serve() {
    let (tx, rx) = crossbeam_channel::unbounded::<ServerMsg>();
    let procs = git::Procs::default();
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
    });

    let srv = server::Server::new(tx.clone(), procs);
    let mut stdin = BufReader::new(std::io::stdin().lock());
    loop {
        // Decoded in two steps so a request we cannot understand (say, from a
        // newer app) still gets an error answer under its id.
        let msg = match read_frame::<_, serde_json::Value>(&mut stdin) {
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
