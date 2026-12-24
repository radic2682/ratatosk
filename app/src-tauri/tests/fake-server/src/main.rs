//! Minimal fake `ratatosk serve`: enough of the protocol to test the app's
//! session handling (Hello, Ping, Home, ListDir, OpenRepo, Log, progress,
//! events, cancel, a slow request).

use std::io::{stdin, stdout, BufReader, BufWriter};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use ratatosk_protocol::*;

fn main() {
    if std::env::args().nth(1).as_deref() != Some("serve") {
        eprintln!("usage: ratatosk serve");
        std::process::exit(2);
    }
    let out = Arc::new(Mutex::new(BufWriter::new(stdout())));
    let send = {
        let out = out.clone();
        move |m: &ServerMsg| {
            let _ = write_frame(&mut *out.lock().unwrap(), m);
        }
    };
    send(&ServerMsg::Hello {
        server_version: "0.0.0-fake".into(),
        features: Vec::new(),
        protocol: PROTOCOL_VERSION,
        pid: std::process::id(),
        arch: std::env::consts::ARCH.into(),
    });
    let cancelled = Arc::new(AtomicBool::new(false));
    let mut input = BufReader::new(stdin());
    let mut repo: Option<String> = None;
    while let Ok(Some(msg)) = read_frame::<_, ClientMsg>(&mut input) {
        let (id, req) = match msg {
            ClientMsg::Cancel { .. } => {
                cancelled.store(true, Ordering::SeqCst);
                continue;
            }
            ClientMsg::Request { id, req } => (id, req),
        };
        let ok = move |v: Response| ServerMsg::Response {
            id,
            result: RpcResult::Ok { value: v },
        };
        let err = move |code, m: &str| ServerMsg::Response {
            id,
            result: RpcResult::Err {
                error: RpcError {
                    code,
                    message: m.into(),
                },
            },
        };
        match req {
            Request::Ping => send(&ok(Response::Pong)),
            Request::Home => {
                let home = std::env::var("HOME").unwrap_or_default();
                send(&ok(Response::Home {
                    home: home.clone(),
                    suggestions: vec![home],
                }))
            }
            Request::ListDir { path } => {
                let home = std::env::var("HOME").unwrap_or_default();
                let p = if path == "~" {
                    home
                } else {
                    path.replacen("~/", &format!("{home}/"), 1)
                };
                match std::fs::read_dir(&p) {
                    Ok(rd) => {
                        let mut entries: Vec<DirEntry> = rd
                            .flatten()
                            .map(|e| {
                                let is_dir = e.file_type().map(|t| t.is_dir()).unwrap_or(false);
                                DirEntry {
                                    name: e.file_name().to_string_lossy().into(),
                                    is_dir,
                                    is_repo: is_dir && e.path().join(".git").exists(),
                                }
                            })
                            .collect();
                        entries.sort_by(|a, b| a.name.cmp(&b.name));
                        send(&ok(Response::Dir { path: p, entries }))
                    }
                    Err(e) => send(&err(ErrorCode::NotFound, &e.to_string())),
                }
            }
            Request::OpenRepo { path } => {
                if !std::path::Path::new(&path).join(".git").exists() {
                    send(&err(ErrorCode::NotARepo, "not a git repository"));
                    continue;
                }
                repo = Some(path.clone());
                send(&ok(Response::Repo {
                    info: RepoInfo {
                        root: path.clone(),
                        name: path.rsplit('/').next().unwrap_or("").into(),
                        head_branch: Some("main".into()),
                        head_sha: Some("0".repeat(40)),
                        commit_count: 1,
                        file_count: 1,
                        watch_mode: "fake".into(),
                        bare: false,
                        submodules: vec![],
                        lfs: None,
                        order: Default::default(),
                    },
                }))
            }
            Request::Log { offset, limit, .. } => {
                if repo.is_none() {
                    send(&err(ErrorCode::NoRepo, "no repo open"));
                    continue;
                }
                let rows = (offset..1.min(offset + limit))
                    .map(|_| GraphRow {
                        sha: "0".repeat(40),
                        short: "0000000".into(),
                        parents: vec![],
                        summary: "fake commit".into(),
                        author: "Fake".into(),
                        email: "fake@example.com".into(),
                        time: 0,
                        lane: 0,
                        color: 0,
                        down: vec![],
                        bends: vec![],
                        refs: vec![],
                    })
                    .collect();
                send(&ok(Response::Log {
                    total: 1,
                    offset,
                    rows,
                    lane_colors: None,
                }))
            }
            Request::Status => {
                send(&ServerMsg::Event {
                    event: Event::WorkTreeChanged {
                        paths: vec!["a.txt".into()],
                    },
                });
                send(&err(ErrorCode::GitFailed, "fake status failure"))
            }
            // Streaming: progress lines every 200 ms; honours Cancel.
            Request::Fetch { .. } => {
                cancelled.store(false, Ordering::SeqCst);
                let send = send.clone();
                let cancelled = cancelled.clone();
                std::thread::spawn(move || {
                    for i in 0..10 {
                        if cancelled.load(Ordering::SeqCst) {
                            send(&err(ErrorCode::Cancelled, "cancelled"));
                            return;
                        }
                        send(&ServerMsg::Progress {
                            id,
                            line: format!("Receiving objects: {}%", i * 10),
                        });
                        std::thread::sleep(Duration::from_millis(200));
                    }
                    send(&ok(Response::Done {
                        summary: Some("fetched".into()),
                    }));
                });
            }
            // Never answers: lets tests kill the server mid-request.
            Request::Pull { .. } => {}
            _ => send(&err(ErrorCode::BadRequest, "not in fake server")),
        }
    }
}
