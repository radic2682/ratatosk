//! Drives the session code without the GUI.
//!
//! cargo run -p ratatosk-app --example smoke -- [options]
//!   --target T        ssh target (default dev@localhost:2222)
//!   --server-dir D    dir holding <arch>/ratatosk (default: app resources)
//!   --version V       version dir on the server (default: app version)
//!   --repo PATH       repo to open (default: skip OpenRepo/Log)
//!   --ssh-opt X       extra ssh argument, repeatable (e.g. -oUserKnownHostsFile=...)
//!   --answer A        auto-answer every askpass prompt with A ("-" = cancel,
//!                     "never" = leave it open);
//!                     without it, prompts are read from stdin
//!   --scenario S      basic (default) | watch | stream | cancel | killmid | many | terminal | perf | history | patches
//!                     (terminal: open a shell in --repo or ~, echo, resize, exit;
//!                     perf: times OpenRepo, Log pages, Refs, Status, Search, then a reconnect;
//!                     history: Reflog, SearchCode and a bisect round trip in --repo, which moves HEAD;
//!                     patches: merge --squash, then format-patch -> am. Needs a scratch clone on a
//!                     branch with nothing staged and at least 4 commits)
//!   --mode M          agent | agentless | auto (default auto)
//!   --ssh PATH        ssh executable override
//!   --cancel-connect-after S  cancel the connect attempt after S seconds
//!   --print-bootstrap V  print the remote bootstrap command for version V and exit
//!   --askpass-exe P   askpass program override (e.g. the release app exe)

use ratatosk_app_lib::askpass::{self, Askpass};
use ratatosk_app_lib::session::{self, ConnectOptions, ConnectionEvent, SessionSink};
use ratatosk_app_lib::terminal::{self, Terminal, TerminalSink};
use ratatosk_protocol::{Event, Request};
use std::io::BufRead;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

struct PrintSink;

impl SessionSink for PrintSink {
    fn connection(&self, ev: ConnectionEvent) {
        println!(
            "[event] ratatosk://connection {}",
            serde_json::to_string(&ev).unwrap()
        );
    }
    fn repo_event(&self, session_id: &str, event: Event) {
        println!(
            "[event] ratatosk://repo-event {session_id} {}",
            serde_json::to_string(&event).unwrap()
        );
    }
    fn progress(&self, _session_id: &str, request_id: u64, client_id: Option<&str>, line: String) {
        println!("[event] ratatosk://progress #{request_id} client={client_id:?} {line}");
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
    let mut mode = ratatosk_app_lib::agentless::ConnectMode::default();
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
            "--mode" => {
                mode = ratatosk_app_lib::agentless::ConnectMode::parse(&val()).expect("mode")
            }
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
                    "[event] ratatosk://prompt-closed {}",
                    serde_json::to_string(&c).unwrap()
                );
                return;
            }
        };
        println!(
            "[event] ratatosk://prompt {}",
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
    opts.mode = mode;
    // the perf scenario connects a second time
    let reconnect_opts = {
        let mut o = ConnectOptions::new(opts.target.clone());
        o.version = opts.version.clone();
        o.server_dirs = opts.server_dirs.clone();
        o.askpass = opts.askpass.clone();
        o.askpass_server = opts.askpass_server.clone();
        o.extra_ssh_args = opts.extra_ssh_args.clone();
        o.ssh_path = opts.ssh_path.clone();
        o.mode = mode;
        o
    };

    if scenario == "terminal" {
        let token = ap.register_attempt("smoke-terminal");
        let topts = terminal::OpenOptions {
            target: target.clone(),
            cwd: repo.clone().unwrap_or_else(|| "~".into()),
            cols: 100,
            rows: 30,
            askpass: opts.askpass.clone().map(|e| (e, token)),
            extra_ssh_args: opts.extra_ssh_args.clone(),
            ssh_path: opts.ssh_path.clone(),
        };
        std::process::exit(run_terminal(topts));
    }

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

    let show =
        |label: &str, r: Result<ratatosk_protocol::Response, ratatosk_protocol::RpcError>| {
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
                        refspecs: vec![],
                        background: false,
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
                            refspecs: vec![],
                            background: false,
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
                println!("sending Pull; kill the server now (pkill -u dev ratatosk)…");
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
            "perf" => {
                let repo = repo.clone().expect("--repo needed");
                let time = |label: &str,
                            t: Instant,
                            r: &Result<
                    ratatosk_protocol::Response,
                    ratatosk_protocol::RpcError,
                >| {
                    let bytes = match r {
                        Ok(v) => serde_json::to_vec(v).map(|b| b.len()).unwrap_or(0),
                        Err(e) => {
                            println!("{label}: ERR {}", e.message);
                            0
                        }
                    };
                    println!(
                        "perf {label:<28} {:>8.1} ms {:>8.1} KB",
                        t.elapsed().as_secs_f64() * 1000.0,
                        bytes as f64 / 1024.0
                    );
                };
                let t = Instant::now();
                let r = s.rpc(Request::OpenRepo { path: repo.clone() }).await;
                time("OpenRepo", t, &r);
                let t1 = Instant::now();
                let r = s
                    .rpc(Request::Log {
                        offset: 0,
                        limit: 200,
                        compact: true,
                    })
                    .await;
                time("Log 0 (compact)", t1, &r);
                println!(
                    "perf {:<28} {:>8.1} ms",
                    "open + first page",
                    t.elapsed().as_secs_f64() * 1000.0
                );
                for (offset, compact) in [(10_000, true), (40_000, true), (40_000, false)] {
                    let t = Instant::now();
                    let r = s
                        .rpc(Request::Log {
                            offset,
                            limit: 200,
                            compact,
                        })
                        .await;
                    let label = format!(
                        "Log {offset} ({})",
                        if compact { "compact" } else { "full" }
                    );
                    time(&label, t, &r);
                }
                let t = Instant::now();
                let r = s.rpc(Request::Refs).await;
                time("Refs", t, &r);
                for i in 0..2 {
                    let t = Instant::now();
                    let r = s.rpc(Request::Status).await;
                    time(&format!("Status #{}", i + 1), t, &r);
                }
                let t = Instant::now();
                let r = s
                    .rpc(Request::Search {
                        query: "fix".into(),
                        limit: 1000,
                    })
                    .await;
                time("Search fix (first)", t, &r);
                let t = Instant::now();
                let r = s
                    .rpc(Request::Search {
                        query: "zzqq".into(),
                        limit: 1000,
                    })
                    .await;
                time("Search zzqq", t, &r);
                let t = Instant::now();
                let r = s.rpc(Request::Ping).await;
                time("Ping", t, &r);
            }
            "history" => {
                // Reflog, code search and a bisect round trip. Bisect moves HEAD: use a scratch clone.
                let repo = repo.clone().expect("--repo needed");
                show("OpenRepo", s.rpc(Request::OpenRepo { path: repo }).await);
                show(
                    "Reflog",
                    s.rpc(Request::Reflog {
                        reference: None,
                        limit: 5,
                    })
                    .await,
                );
                show(
                    "SearchCode",
                    s.rpc(Request::SearchCode {
                        query: "needle".into(),
                        regex: false,
                        ignore_case: false,
                        path: None,
                        limit: 3,
                        all_refs: true,
                    })
                    .await,
                );
                show(
                    "BisectStart",
                    s.rpc(Request::BisectStart {
                        bad: Some("HEAD".into()),
                        good: vec!["HEAD~6".into()],
                    })
                    .await,
                );
                show("Status (bisect)", s.rpc(Request::Status).await);
                show(
                    "BisectMark good",
                    s.rpc(Request::BisectMark {
                        mark: ratatosk_protocol::BisectMarkKind::Good,
                        sha: None,
                    })
                    .await,
                );
                show("Status (bisect)", s.rpc(Request::Status).await);
                show("BisectReset", s.rpc(Request::BisectReset).await);
                show("Status (after reset)", s.rpc(Request::Status).await);
            }
            "patches" => {
                // Creates and deletes the branches smoke-patches and smoke-squash in --repo.
                use ratatosk_protocol::{MergeMode, PatchMode, Response};
                let repo = repo.clone().expect("--repo needed");
                show("OpenRepo", s.rpc(Request::OpenRepo { path: repo }).await);
                let branch = match s.rpc(Request::Status).await {
                    Ok(Response::Status { status }) => status.branch.expect("on a branch"),
                    other => panic!("{other:?}"),
                };
                let data = match s
                    .rpc(Request::FormatPatch {
                        shas: vec!["HEAD".into()],
                        base: None,
                    })
                    .await
                {
                    Ok(Response::Patch { name, data, .. }) => {
                        println!("patch {name}: {} base64 bytes", data.len());
                        data
                    }
                    other => panic!("{other:?}"),
                };
                let at = |name: &str, start: &str| Request::CreateBranch {
                    name: name.into(),
                    start: Some(start.into()),
                    checkout: true,
                };
                let back = || Request::Checkout {
                    branch: branch.clone(),
                };
                show("Branch HEAD~1", s.rpc(at("smoke-patches", "HEAD~1")).await);
                let am = Request::ApplyPatch {
                    data,
                    mode: PatchMode::Am,
                };
                show("ApplyPatch am", s.rpc(am).await);
                show("Status (after am)", s.rpc(Request::Status).await);
                show("Checkout", s.rpc(back()).await);
                show("Branch HEAD~3", s.rpc(at("smoke-squash", "HEAD~3")).await);
                let squash = Request::Merge {
                    branch: branch.clone(),
                    mode: MergeMode::Squash,
                };
                show("Merge --squash", s.rpc(squash).await);
                show("Status (squash)", s.rpc(Request::Status).await);
                let abort = Request::Operation {
                    action: ratatosk_protocol::OperationAction::Abort,
                };
                show("Abort squash", s.rpc(abort).await);
                show("Checkout", s.rpc(back()).await);
                for name in ["smoke-patches", "smoke-squash"] {
                    let delete = Request::DeleteBranch {
                        name: name.into(),
                        force: true,
                    };
                    show("DeleteBranch", s.rpc(delete).await);
                }
            }
            other => panic!("unknown scenario {other}"),
        }
    });

    if scenario == "perf" {
        let t = Instant::now();
        s.disconnect_blocking(Duration::from_secs(3));
        println!(
            "perf {:<28} {:>8.1} ms",
            "disconnect",
            t.elapsed().as_secs_f64() * 1000.0
        );
        let t = Instant::now();
        match session::connect(reconnect_opts, Arc::new(PrintSink)) {
            Ok(c) => {
                println!(
                    "perf {:<28} {:>8.1} ms",
                    "reconnect",
                    t.elapsed().as_secs_f64() * 1000.0
                );
                c.session.disconnect_blocking(Duration::from_secs(3));
            }
            Err(e) => println!("reconnect failed: {e}"),
        }
        return;
    }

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

/// Collects terminal output for the terminal scenario.
#[derive(Default)]
struct TermSink {
    out: std::sync::Mutex<Vec<u8>>,
    exit: std::sync::Mutex<Option<Option<i32>>>,
    batches: std::sync::atomic::AtomicUsize,
}

impl TerminalSink for TermSink {
    fn data(&self, _id: &str, bytes: &[u8]) {
        self.batches
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.out.lock().unwrap().extend_from_slice(bytes);
    }
    fn exit(&self, id: &str, code: Option<i32>) {
        println!(
            "[event] ratatosk://terminal {}",
            serde_json::to_string(&terminal::TerminalEvent::exit(id, code)).unwrap()
        );
        *self.exit.lock().unwrap() = Some(code);
    }
}

impl TermSink {
    fn wait(&self, what: &str, secs: u64) -> bool {
        let end = Instant::now() + Duration::from_secs(secs);
        while Instant::now() < end {
            if String::from_utf8_lossy(&self.out.lock().unwrap()).contains(what) {
                return true;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        false
    }
}

fn run_terminal(opts: terminal::OpenOptions) -> i32 {
    let sink = Arc::new(TermSink::default());
    let cmd = match terminal::ssh_command("smoke-terminal", &opts) {
        Ok(c) => c,
        Err(e) => {
            println!("TERMINAL FAILED: {e}");
            return 1;
        }
    };
    println!(
        "remote command: {}",
        terminal::remote_command(&opts.cwd).unwrap()
    );
    let t0 = Instant::now();
    let t = Terminal::spawn(
        "smoke-terminal".into(),
        cmd,
        opts.cols,
        opts.rows,
        sink.clone(),
        Box::new(|| println!("[sink] terminal ended")),
    )
    .expect("spawn terminal");
    let mut ok = true;
    let mut check = |label: &str, good: bool| {
        println!("{} {label}", if good { "PASS" } else { "FAIL" });
        ok &= good;
    };
    t.write(b"echo ratatosk-$((40+2)) in $(pwd)\r".to_vec())
        .unwrap();
    check("echo", sink.wait("ratatosk-42 in", 20));
    println!("  first output after {:?}", t0.elapsed());
    t.resize(132, 43).unwrap();
    t.write(b"stty size\r".to_vec()).unwrap();
    check("resize (stty size = 43 132)", sink.wait("43 132", 10));
    t.write(b"exit 7\r".to_vec()).unwrap();
    let end = Instant::now() + Duration::from_secs(10);
    while sink.exit.lock().unwrap().is_none() && Instant::now() < end {
        std::thread::sleep(Duration::from_millis(20));
    }
    let exit = *sink.exit.lock().unwrap();
    check("exit code 7", exit == Some(Some(7)));
    let out = String::from_utf8_lossy(&sink.out.lock().unwrap()).to_string();
    println!(
        "--- output ({} bytes in {} batches) ---\n{}\n---",
        out.len(),
        sink.batches.load(std::sync::atomic::Ordering::SeqCst),
        out.escape_debug()
    );
    if ok {
        0
    } else {
        1
    }
}
