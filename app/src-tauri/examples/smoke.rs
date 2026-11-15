//! Drives the session code without the GUI.
//!
//! cargo run -p strata-app --example smoke -- [options]
//!   --target T        ssh target (default dev@localhost:2222)
//!   --server-dir D    dir holding <arch>/strata (default: app resources)
//!   --version V       version dir on the server (default: app version)
//!   --repo PATH       repo to open (default: skip OpenRepo/Log)
//!   --ssh-opt X       extra ssh argument, repeatable (e.g. -oUserKnownHostsFile=...)
//!   --answer A        auto-answer every askpass prompt with A ("-" = cancel,
//!                     "never" = leave it open);
//!                     without it, prompts are read from stdin
//!   --scenario S      basic (default) | watch | stream | cancel | killmid | many
//!   --ssh PATH        ssh executable override
//!   --cancel-connect-after S  cancel the connect attempt after S seconds
//!   --print-bootstrap V  print the remote bootstrap command for version V and exit
//!   --askpass-exe P   askpass program override (e.g. the release app exe)

use std::io::BufRead;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};
use strata_app_lib::askpass::{self, Askpass};
use strata_app_lib::session::{self, ConnectOptions, ConnectionEvent, SessionSink};
use strata_protocol::{Event, Request};

struct PrintSink;

impl SessionSink for PrintSink {
    fn connection(&self, ev: ConnectionEvent) {
        println!(
            "[event] strata://connection {}",
            serde_json::to_string(&ev).unwrap()
        );
    }
    fn repo_event(&self, session_id: &str, event: Event) {
        println!(
            "[event] strata://repo-event {session_id} {}",
            serde_json::to_string(&event).unwrap()
        );
    }
    fn progress(&self, _session_id: &str, request_id: u64, client_id: Option<&str>, line: String) {
        println!("[event] strata://progress #{request_id} client={client_id:?} {line}");
    }
    fn closed(&self, session_id: &str) {
        println!("[sink] closed {session_id}");
    }
}

fn main() {
    // ssh runs this exe as SSH_ASKPASS too.
    askpass::run_client_if_requested();

    let mut target = "dev@localhost:2222".to_string();
    let mut server_dir: Option<PathBuf> = None;
    let mut version: Option<String> = None;
    let mut repo: Option<String> = None;
    let mut ssh_opts = Vec::new();
    let mut answer: Option<String> = None;
    let mut scenario = "basic".to_string();
    let mut ssh: Option<PathBuf> = None;
    let mut askpass_exe: Option<PathBuf> = None;
    let mut cancel_after: Option<f64> = None;
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        let mut val = || args.next().expect("missing value");
        match a.as_str() {
            "--target" => target = val(),
            "--server-dir" => server_dir = Some(val().into()),
            "--version" => version = Some(val()),
            "--repo" => repo = Some(val()),
            "--ssh-opt" => ssh_opts.push(val()),
            "--answer" => answer = Some(val()),
            "--scenario" => scenario = val(),
            "--cancel-connect-after" => cancel_after = Some(val().parse().expect("seconds")),
            "--print-bootstrap" => {
                let sums = server_dir
                    .as_ref()
                    .map(|d| session::bundled_checksums(std::slice::from_ref(d)))
                    .unwrap_or_default();
                println!("{}", session::bootstrap_command(&val(), &sums));
                return;
            }
            "--ssh" => ssh = Some(val().into()),
            "--askpass-exe" => askpass_exe = Some(val().into()),
            other => panic!("unknown arg {other}"),
        }
    }

    let ap_slot: Arc<std::sync::OnceLock<Arc<Askpass>>> = Arc::new(std::sync::OnceLock::new());
    let slot = ap_slot.clone();
    let ap = Askpass::start(move |ev| {
        let ev = match ev {
            askpass::AskpassEvent::Prompt(p) => p,
            askpass::AskpassEvent::Closed(c) => {
                println!(
                    "[event] strata://prompt-closed {}",
                    serde_json::to_string(&c).unwrap()
                );
                return;
            }
        };
        println!(
            "[event] strata://prompt {}",
            serde_json::to_string(&ev).unwrap()
        );
        let reply = match answer.as_deref() {
            Some("never") => return, // leave the prompt open
            Some("-") => None,
            Some(a) => Some(a.to_string()),
            None => {
                eprint!("answer (empty line = cancel)> ");
                let mut l = String::new();
                std::io::stdin().lock().read_line(&mut l).ok();
                let l = l.trim_end().to_string();
                if l.is_empty() {
                    None
                } else {
                    Some(l)
                }
            }
        };
        let ap = slot.get().unwrap().clone();
        let id = ev.prompt_id.clone();
        // Answer from another thread, as the UI would.
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            ap.answer(&id, reply);
        });
    })
    .expect("askpass listener");
    ap_slot.set(ap.clone()).ok();

    let mut opts = ConnectOptions::new(target.clone());
    opts.server_dirs = match server_dir {
        Some(d) => vec![d],
        None => session::default_server_dirs(None),
    };
    if let Some(v) = version {
        opts.version = v;
    }
    let mut env = ap.env().expect("askpass env");
    if let Some(exe) = askpass_exe {
        env.exe = exe;
    }
    opts.askpass = Some(env);
    opts.askpass_server = Some(ap.clone());
    opts.extra_ssh_args = ssh_opts;
    opts.ssh_path = ssh;

    let rt = tokio::runtime::Runtime::new().unwrap();
    let t0 = Instant::now();
    let attempt = Arc::new(session::Attempt::default());
    opts.attempt = Some(attempt.clone());
    if let Some(secs) = cancel_after {
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_secs_f64(secs));
            println!("cancelling the connect attempt");
            attempt.cancel();
        });
    }
    let connected = match session::connect(opts, Arc::new(PrintSink)) {
        Ok(c) => c,
        Err(e) => {
            println!("CONNECT FAILED after {:?}:\n{e}", t0.elapsed());
            std::process::exit(1);
        }
    };
    let s = connected.session;
    println!(
        "connected in {:?}: session {} hello {} latency {:?}ms",
        t0.elapsed(),
        s.id,
        serde_json::to_string(&connected.hello).unwrap(),
        connected.latency_ms
    );

    let show = |label: &str, r: Result<strata_protocol::Response, strata_protocol::RpcError>| {
        let s = match r {
            Ok(v) => format!("OK {}", serde_json::to_string(&v).unwrap()),
            Err(e) => format!("ERR {}", serde_json::to_string(&e).unwrap()),
        };
        let s = if s.chars().count() > 600 {
            format!("{}…", s.chars().take(600).collect::<String>())
        } else {
            s
        };
        println!("{label}: {s}");
    };

    rt.block_on(async {
        match scenario.as_str() {
            "basic" => {
                let t = Instant::now();
                show("Ping", s.rpc(Request::Ping).await);
                println!("  ping took {:?}", t.elapsed());
                show("Home", s.rpc(Request::Home).await);
                show(
                    "ListDir ~",
                    s.rpc(Request::ListDir { path: "~".into() }).await,
                );
                if let Some(repo) = &repo {
                    show(
                        "OpenRepo",
                        s.rpc(Request::OpenRepo { path: repo.clone() }).await,
                    );
                    show(
                        "Log",
                        s.rpc(Request::Log {
                            offset: 0,
                            limit: 5,
                            compact: false,
                        })
                        .await,
                    );
                    show("Refs", s.rpc(Request::Refs).await);
                    show("Status", s.rpc(Request::Status).await);
                }
                show(
                    "OpenRepo /nonexistent",
                    s.rpc(Request::OpenRepo {
                        path: "/nonexistent".into(),
                    })
                    .await,
                );
            }
            "watch" => {
                let repo = repo.clone().expect("--repo needed");
                show("OpenRepo", s.rpc(Request::OpenRepo { path: repo }).await);
                println!("watching for 6 s; change files in the repo now…");
                tokio::time::sleep(Duration::from_secs(6)).await;
                show("Status", s.rpc(Request::Status).await);
            }
            "stream" => {
                show(
                    "Fetch",
                    s.rpc(Request::Fetch {
                        remote: None,
                        prune: false,
                    })
                    .await,
                );
            }
            "cancel" => {
                let s2 = s.clone();
                let h = tokio::spawn(async move {
                    s2.rpc_tagged(
                        Request::Fetch {
                            remote: None,
                            prune: false,
                        },
                        Some("fetch-1".into()),
                    )
                    .await
                });
                tokio::time::sleep(Duration::from_millis(500)).await;
                s.cancel_client("fetch-1").unwrap();
                show("Fetch (cancelled)", h.await.unwrap());
            }
            "killmid" => {
                println!("sending Pull; kill the server now (pkill -u dev strata)…");
                let t = Instant::now();
                show(
                    "Pull",
                    s.rpc(Request::Pull {
                        mode: Default::default(),
                    })
                    .await,
                );
                println!("  rpc settled after {:?}", t.elapsed());
                tokio::time::sleep(Duration::from_millis(500)).await;
                show("Ping after kill", s.rpc(Request::Ping).await);
            }
            "many" => {
                let t = Instant::now();
                let mut ok = 0;
                for _ in 0..50 {
                    if s.rpc(Request::Ping).await.is_ok() {
                        ok += 1;
                    }
                }
                println!("50 sequential pings: {ok} ok in {:?}", t.elapsed());
                let t = Instant::now();
                let handles: Vec<_> = (0..200)
                    .map(|_| {
                        let s = s.clone();
                        tokio::spawn(async move { s.rpc(Request::Ping).await.is_ok() })
                    })
                    .collect();
                let mut ok = 0;
                for h in handles {
                    if h.await.unwrap() {
                        ok += 1;
                    }
                }
                println!("200 concurrent pings: {ok} ok in {:?}", t.elapsed());
            }
            other => panic!("unknown scenario {other}"),
        }
    });

    if scenario == "killmid" {
        std::thread::sleep(Duration::from_millis(500));
        println!("closed: {}", s.is_closed());
        return;
    }
    let t = Instant::now();
    s.disconnect_blocking(Duration::from_secs(3));
    std::thread::sleep(Duration::from_millis(300));
    println!(
        "disconnected in {:?}, closed={}",
        t.elapsed(),
        s.is_closed()
    );
}
