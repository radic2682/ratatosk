//! Agentless mode against the WSL test server (see docs/spec.md, Test
//! environment): `dev@localhost:2222`, key auth.
//!
//!   cargo test -p ratatosk-app --test agentless -- --ignored --nocapture --test-threads=1
//!
//! `live_agentless_round_trip` builds a scratch repository (with a bare
//! remote) under /home/dev/qa, then drives open/log/status/stage/hunk/commit/
//! push/polling through the agentless engine. File names and messages are
//! hostile on purpose. `live_agentless_vs_agent_timing` prints open + first
//! page times on /home/dev/repos/git in both modes (the agent run needs
//! `app/src-tauri/resources/server/x86_64/ratatosk`).

use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ratatosk_app_lib::agentless::ConnectMode;
use ratatosk_app_lib::session::{self, ConnectOptions, ConnectionEvent, Session, SessionSink};
use ratatosk_protocol::{ChangeKind, DiffTarget, Event, GraphOrder, Request, Response};

const TARGET: &str = "dev@localhost:2222";
const T: Duration = Duration::from_secs(120);

#[derive(Default)]
struct Sink {
    events: Mutex<Vec<Event>>,
    progress: Mutex<Vec<String>>,
}

impl SessionSink for Sink {
    fn connection(&self, _ev: ConnectionEvent) {}
    fn repo_event(&self, _session_id: &str, event: Event) {
        self.events.lock().unwrap().push(event);
    }
    fn progress(&self, _s: &str, _id: u64, _c: Option<&str>, line: String) {
        self.progress.lock().unwrap().push(line);
    }
}

impl Sink {
    fn take(&self) -> Vec<Event> {
        std::mem::take(&mut *self.events.lock().unwrap())
    }

    /// Waits until an event matching `f` arrives (polling runs every 3 s).
    fn wait_for(&self, what: &str, f: impl Fn(&Event) -> bool) -> Event {
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(30) {
            if let Some(e) = self.events.lock().unwrap().iter().find(|e| f(e)) {
                return e.clone();
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        panic!("no {what} event; got {:?}", self.events.lock().unwrap());
    }
}

/// Runs a shell command on the test server (outside Ratatosk).
fn remote(script: &str) -> String {
    let out = Command::new("ssh")
        .args(["-o", "BatchMode=yes", "-p", "2222", "dev@localhost", script])
        .output()
        .expect("ssh");
    assert!(
        out.status.success(),
        "remote script failed: {script}\n{}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).into_owned()
}

fn connect(mode: ConnectMode, sink: Arc<Sink>) -> Arc<Session> {
    let mut opts = ConnectOptions::new(TARGET);
    opts.mode = mode;
    opts.server_dirs = session::default_server_dirs(None);
    session::connect(opts, sink).expect("connect").session
}

fn rpc(s: &Session, req: Request) -> Response {
    match s.rpc_blocking(req.clone(), T) {
        Ok(r) => r,
        Err(e) => panic!("{req:?} failed: {e:?}"),
    }
}

fn status(s: &Session) -> ratatosk_protocol::Status {
    match rpc(s, Request::Status) {
        Response::Status { status } => status,
        other => panic!("{other:?}"),
    }
}

#[test]
#[ignore]
fn live_agentless_round_trip() {
    let dir = format!("/home/dev/qa/agentless-{}", std::process::id());
    remote(&format!(
        "set -e; rm -rf {dir}; mkdir -p {dir}; cd {dir}; git init -q --bare remote.git; \
         git clone -q remote.git work 2>/dev/null; cd work; \
         git config user.name Tester; git config user.email tester@example.invalid; \
         seq 1 20 > f.txt; \
         git add f.txt; git commit -q -m init; git push -q origin HEAD 2>/dev/null"
    ));
    let work = format!("{dir}/work");

    let sink = Arc::new(Sink::default());
    let s = connect(ConnectMode::Agentless, sink.clone());
    match s.meta().hello {
        Some(ratatosk_protocol::ServerMsg::Hello {
            server_version,
            arch,
            ..
        }) => {
            assert_eq!(server_version, "agentless");
            assert_eq!(arch, "x86_64");
        }
        other => panic!("{other:?}"),
    }
    assert!(s.ping(Duration::from_secs(10)).is_ok());

    // browsing
    match rpc(&s, Request::ListDir { path: dir.clone() }) {
        Response::Dir { entries, .. } => {
            let w = entries.iter().find(|e| e.name == "work").unwrap();
            assert!(w.is_dir && w.is_repo);
        }
        other => panic!("{other:?}"),
    }

    // open + log
    let info = match rpc(&s, Request::OpenRepo { path: work.clone() }) {
        Response::Repo { info } => info,
        other => panic!("{other:?}"),
    };
    assert_eq!(info.watch_mode, "poll (agentless)");
    assert_eq!(info.commit_count, 1);
    assert_eq!(info.file_count, 1);
    assert!(info.head_branch.is_some());
    match rpc(
        &s,
        Request::Log {
            offset: 0,
            limit: 50,
            compact: true,
        },
    ) {
        Response::Log { total, rows, .. } => {
            assert_eq!(total, 1);
            assert_eq!(rows[0].summary, "init");
            assert_eq!(rows[0].author, "Tester");
        }
        other => panic!("{other:?}"),
    }

    // a hostile file name appears through polling
    let nasty = "q $(touch PWNED) `id` 'x' \"y\" \\z ; *.txt";
    sink.take();
    remote(&format!(
        "cd {work} && n=\"$(printf %s {} | base64 -d)\" && printf 'data\\n' > \"$n\"",
        b64enc(nasty.as_bytes())
    ));
    let ev = sink.wait_for("WorkTreeChanged", |e| {
        matches!(e, Event::WorkTreeChanged { .. })
    });
    println!("event: {ev:?}");
    let st = status(&s);
    let untracked = st
        .unstaged
        .iter()
        .find(|f| f.kind == ChangeKind::Untracked)
        .expect("untracked file");
    assert_eq!(untracked.path, nasty);

    // stage it, then check nothing was executed
    sink.take();
    rpc(
        &s,
        Request::Stage {
            paths: vec![nasty.into()],
        },
    );
    assert!(sink.take().contains(&Event::IndexChanged));
    let st = status(&s);
    assert!(st.staged.iter().any(|f| f.path == nasty));
    assert_eq!(
        remote(&format!("ls {work}/PWNED 2>/dev/null || echo none")).trim(),
        "none"
    );

    // two hunks; stage only the second
    remote(&format!(
        "cd {work} && sed -i 's/^2$/TWO/; s/^18$/EIGHTEEN/' f.txt"
    ));
    let diff = match rpc(
        &s,
        Request::Diff {
            target: DiffTarget::Unstaged,
            path: "f.txt".into(),
            ignore_whitespace: false,
        },
    ) {
        Response::Diff { diff } => diff,
        other => panic!("{other:?}"),
    };
    assert_eq!(diff.hunks.len(), 2);
    rpc(
        &s,
        Request::StageHunk {
            path: "f.txt".into(),
            hunk: 1,
            reverse: false,
            hunk_id: Some(diff.hunks[1].id.clone()),
        },
    );
    let staged = match rpc(
        &s,
        Request::Diff {
            target: DiffTarget::Staged,
            path: "f.txt".into(),
            ignore_whitespace: false,
        },
    ) {
        Response::Diff { diff } => diff,
        other => panic!("{other:?}"),
    };
    assert_eq!(staged.hunks.len(), 1);
    assert!(staged.hunks[0].lines.iter().any(|l| l.text == "EIGHTEEN"));
    // a stale hunk id is refused
    let stale = s.rpc_blocking(
        Request::StageHunk {
            path: "f.txt".into(),
            hunk: 0,
            reverse: false,
            hunk_id: Some("000000000000".into()),
        },
        T,
    );
    assert_eq!(
        stale.unwrap_err().code,
        ratatosk_protocol::ErrorCode::Conflict
    );

    // commit with a message the shell would love to eat
    let message = "Add 'quoted' \"things\" $(whoami) `id`\n\nbody line\\n\n  indented; rm -rf ~\n";
    sink.take();
    match rpc(
        &s,
        Request::Commit {
            message: message.into(),
            amend: false,
            sign_off: false,
            no_verify: false,
            sign: None,
        },
    ) {
        Response::Done { .. } => {}
        other => panic!("{other:?}"),
    }
    let ev = sink.take();
    assert!(
        ev.iter()
            .any(|e| matches!(e, Event::RefsChanged { total: 2 })),
        "{ev:?}"
    );
    let head = match rpc(
        &s,
        Request::Log {
            offset: 0,
            limit: 1,
            compact: false,
        },
    ) {
        Response::Log { rows, .. } => rows[0].clone(),
        other => panic!("{other:?}"),
    };
    match rpc(
        &s,
        Request::CommitDetail {
            sha: head.sha.clone(),
        },
    ) {
        Response::CommitDetail { detail } => {
            assert_eq!(detail.message, message.trim_end_matches('\n'));
            assert!(detail.files.iter().any(|f| f.path == nasty));
            assert!(detail.files.iter().any(|f| f.path == "f.txt"));
        }
        other => panic!("{other:?}"),
    }

    // push streams progress and reaches the remote
    sink.progress.lock().unwrap().clear();
    rpc(
        &s,
        Request::Push {
            force: false,
            set_upstream: false,
            tags: false,
            branch: None,
        },
    );
    let remote_head = remote(&format!("git -C {dir}/remote.git rev-parse HEAD"));
    assert_eq!(remote_head.trim(), head.sha);
    println!("push progress: {:?}", sink.progress.lock().unwrap());

    // a PR head fetched by explicit refspec from the base remote
    remote(&format!(
        "git -C {dir}/remote.git update-ref refs/pull/7/head HEAD && echo ok"
    ));
    rpc(
        &s,
        Request::Fetch {
            remote: Some("origin".into()),
            prune: false,
            refspecs: vec!["+refs/pull/7/head:refs/remotes/origin/pr/7".into()],
            background: false,
        },
    );
    let pr = remote(&format!("git -C {work} rev-parse refs/remotes/origin/pr/7"));
    assert_eq!(pr.trim(), head.sha);
    assert!(s
        .rpc_blocking(
            Request::Fetch {
                remote: Some("origin".into()),
                prune: false,
                refspecs: vec!["--upload-pack=touch PWNED".into()],
                background: false,
            },
            T,
        )
        .is_err());

    // a commit made in a terminal shows up through polling
    sink.take();
    remote(&format!(
        "cd {work} && git commit -q -am 'from terminal' && echo ok"
    ));
    sink.wait_for("RefsChanged", |e| {
        matches!(e, Event::RefsChanged { total: 3 })
    });

    // arguments arrive byte for byte: .gitignore patterns written and read back
    let patterns = [
        "plain",
        "$(touch PWNED2)",
        "`id`",
        "back\\slash",
        "\\0101",
        "%b \\c",
        "tab\there",
        "'single' \"double\"",
        "한글/파일",
        "-rf",
        "=lead",
    ];
    for p in patterns {
        rpc(&s, Request::Ignore { pattern: p.into() });
    }
    let blob = match rpc(
        &s,
        Request::Blob {
            rev: None,
            path: ".gitignore".into(),
            max_bytes: 1 << 20,
            raw: false,
        },
    ) {
        Response::Blob { data, .. } => data,
        other => panic!("{other:?}"),
    };
    let text = String::from_utf8(b64(&blob)).unwrap();
    assert_eq!(text.lines().collect::<Vec<_>>(), patterns.to_vec());
    assert_eq!(
        remote(&format!("ls {work}/PWNED2 2>/dev/null || echo none")).trim(),
        "none"
    );

    // branches and stash
    rpc(
        &s,
        Request::CreateBranch {
            name: "topic/x".into(),
            start: None,
            checkout: true,
        },
    );
    assert_eq!(status(&s).branch.as_deref(), Some("topic/x"));
    rpc(
        &s,
        Request::StashSave {
            message: Some("wip $(x)".into()),
            include_untracked: true,
            paths: None,
        },
    );
    match rpc(&s, Request::Refs) {
        Response::Refs { refs } => {
            assert_eq!(refs.stashes.len(), 1);
            assert!(refs.stashes[0].message.contains("wip $(x)"));
        }
        other => panic!("{other:?}"),
    }
    rpc(
        &s,
        Request::StashPop {
            index: 0,
            sha: None,
        },
    );

    // search over the loaded log
    match rpc(
        &s,
        Request::Search {
            query: "terminal".into(),
            limit: 10,
        },
    ) {
        Response::SearchHits { rows } => assert_eq!(rows, vec![0]),
        other => panic!("{other:?}"),
    }

    // not served here
    let e = s
        .rpc_blocking(
            Request::RebasePlan {
                onto: "HEAD~1".into(),
                keep_merges: false,
            },
            T,
        )
        .unwrap_err();
    assert_eq!(e.code, ratatosk_protocol::ErrorCode::BadRequest);
    assert!(e.message.contains("agentless"));

    s.disconnect_blocking(Duration::from_secs(5));
    remote(&format!("rm -rf {dir}"));
}

fn b64(s: &str) -> Vec<u8> {
    let val = |c: u8| match c {
        b'A'..=b'Z' => c - b'A',
        b'a'..=b'z' => c - b'a' + 26,
        b'0'..=b'9' => c - b'0' + 52,
        b'+' => 62,
        _ => 63,
    };
    let bytes: Vec<u8> = s.bytes().filter(|&c| c != b'=').collect();
    let mut out = Vec::new();
    for chunk in bytes.chunks(4) {
        let mut n: u32 = 0;
        for (i, &c) in chunk.iter().enumerate() {
            n |= (val(c) as u32) << (18 - 6 * i);
        }
        out.push((n >> 16) as u8);
        if chunk.len() > 2 {
            out.push((n >> 8) as u8);
        }
        if chunk.len() > 3 {
            out.push(n as u8);
        }
    }
    out
}

fn time_open(mode: ConnectMode) -> (Duration, Duration, Duration, u32) {
    let sink = Arc::new(Sink::default());
    let t0 = Instant::now();
    let s = connect(mode, sink);
    let connected = t0.elapsed();
    let t1 = Instant::now();
    let total = match rpc(
        &s,
        Request::OpenRepo {
            path: "/home/dev/repos/git".into(),
        },
    ) {
        Response::Repo { info } => info.commit_count,
        other => panic!("{other:?}"),
    };
    let opened = t1.elapsed();
    let t2 = Instant::now();
    match rpc(
        &s,
        Request::Log {
            offset: 0,
            limit: 200,
            compact: true,
        },
    ) {
        Response::Log { rows, .. } => assert_eq!(rows.len(), 200),
        other => panic!("{other:?}"),
    }
    let page = t2.elapsed();
    s.disconnect_blocking(Duration::from_secs(5));
    (connected, opened, page, total)
}

/// Stash, unstage, discard and messages: what must not lose or mix up work.
#[test]
#[ignore]
fn live_agentless_keeps_work() {
    let dir = format!("/home/dev/qa/agentless-keeps-{}", std::process::id());
    remote(&format!(
        "set -e; rm -rf {dir}; mkdir -p {dir}/new; cd {dir}; git init -q work; cd work; \
         git config user.name Tester; git config user.email tester@example.invalid; \
         printf 'a\nb\n' > f; seq 1 9 > old.txt; echo g > gone.txt; \
         git add .; git commit -q -m init; cd ../new; git init -q; echo a > a.txt"
    ));
    let work = format!("{dir}/work");
    let git = |args: &str| remote(&format!("git -C {work} {args}"));
    let s = connect(ConnectMode::Agentless, Arc::new(Sink::default()));
    rpc(&s, Request::OpenRepo { path: work.clone() });
    let hunk = |path: &str| match rpc(
        &s,
        Request::Diff {
            target: DiffTarget::Unstaged,
            path: path.into(),
            ignore_whitespace: false,
        },
    ) {
        Response::Diff { mut diff } => diff.hunks.remove(0),
        other => panic!("{other:?}"),
    };

    // one changed line of two: -a -b +A +B
    remote(&format!("printf 'A\nB\n' > {work}/f"));
    let h = hunk("f");
    rpc(
        &s,
        Request::StageLines {
            path: "f".into(),
            hunk: 0,
            lines: vec![0, 2],
            reverse: false,
            hunk_id: Some(h.id),
        },
    );
    assert_eq!(git("show :f"), "A\nb\n");
    git("reset -q --hard");

    // a staged rename and a staged deletion, stashed and popped
    git("mv old.txt new.txt");
    git("rm -q gone.txt");
    rpc(
        &s,
        Request::StashSave {
            message: None,
            include_untracked: false,
            paths: Some(vec!["new.txt".into(), "gone.txt".into()]),
        },
    );
    assert_eq!(git("status --porcelain"), "");
    rpc(
        &s,
        Request::StashPop {
            index: 0,
            sha: None,
        },
    );
    let files = remote(&format!("ls {work}"));
    assert_eq!(
        files.split_whitespace().collect::<Vec<_>>(),
        ["f", "new.txt"]
    );
    git("reset -q --hard");
    git("clean -fdq");

    // `git add -N` files go away, whole and as a hunk
    remote(&format!(
        "cd {work}; echo 1 > n1; echo 2 > n2; echo x >> f; git add -N n1 n2"
    ));
    rpc(
        &s,
        Request::Discard {
            paths: vec!["n1".into(), "f".into()],
        },
    );
    let h = hunk("n2");
    rpc(
        &s,
        Request::DiscardHunk {
            path: "n2".into(),
            hunk: 0,
            lines: None,
            hunk_id: Some(h.id),
        },
    );
    assert_eq!(git("status --porcelain"), "");

    rpc(
        &s,
        Request::CreateTag {
            name: "v1".into(),
            target: "HEAD".into(),
            message: Some("# One\n\n#12 fixed".into()),
        },
    );
    assert_eq!(
        git("tag -l --format='%(contents)' v1").trim(),
        "# One\n\n#12 fixed"
    );

    // a merge that stopped, continued
    remote(&format!(
        "cd {work}; git checkout -q -b other; echo o > f; git commit -q -am o; \
         git checkout -q -; echo m > f; git commit -q -am m"
    ));
    let merge = Request::Merge {
        branch: "other".into(),
        mode: Default::default(),
    };
    assert!(s.rpc_blocking(merge, T).is_err());
    remote(&format!("cd {work}; echo both > f; git add f"));
    rpc(
        &s,
        Request::Operation {
            action: ratatosk_protocol::OperationAction::Continue,
        },
    );
    assert!(!git("log -1 --format=%B").contains('#'));

    // nothing to fetch from: fails at once, asks nothing
    git("remote add origin ssh://nobody@localhost:2222/none.git");
    let t = Instant::now();
    let fetch = Request::Fetch {
        remote: Some("origin".into()),
        prune: false,
        refspecs: vec![],
        background: true,
    };
    assert!(s.rpc_blocking(fetch, T).is_err());
    assert!(t.elapsed() < Duration::from_secs(20));

    // before the first commit
    rpc(
        &s,
        Request::OpenRepo {
            path: format!("{dir}/new"),
        },
    );
    let paths = || vec!["a.txt".to_string()];
    rpc(&s, Request::Stage { paths: paths() });
    remote(&format!("echo b >> {dir}/new/a.txt"));
    rpc(&s, Request::Unstage { paths: paths() });
    let st = status(&s);
    assert!(st.staged.is_empty() && st.unstaged.len() == 1);
    assert_eq!(remote(&format!("cat {dir}/new/a.txt")), "a\nb\n");
    s.disconnect();
    remote(&format!("rm -rf {dir}"));
}

#[test]
#[ignore]
fn live_agentless_vs_agent_timing() {
    for mode in [ConnectMode::Agent, ConnectMode::Agentless] {
        // once to warm caches, once measured
        let _ = time_open(mode);
        let (c, o, p, n) = time_open(mode);
        println!(
            "{mode:?}: connect {:?}, open {:?} ({n} commits), first page {:?}, open+page {:?}",
            c,
            o,
            p,
            o + p
        );
    }
}

fn b64enc(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut s = String::new();
    for c in data.chunks(3) {
        let n = (c[0] as u32) << 16
            | (*c.get(1).unwrap_or(&0) as u32) << 8
            | *c.get(2).unwrap_or(&0) as u32;
        s.push(T[(n >> 18) as usize & 63] as char);
        s.push(T[(n >> 12) as usize & 63] as char);
        s.push(if c.len() > 1 {
            T[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        s.push(if c.len() > 2 {
            T[n as usize & 63] as char
        } else {
            '='
        });
    }
    s
}

/// Agentless lays out the graph on the client with the same code as the
/// server: pages must come out identical.
#[test]
#[ignore]
fn live_agentless_graph_matches_agent() {
    let page = |s: &Session, offset: u32| match rpc(
        s,
        Request::Log {
            offset,
            limit: 200,
            compact: true,
        },
    ) {
        Response::Log {
            total,
            rows,
            lane_colors,
            ..
        } => (total, rows, lane_colors),
        other => panic!("{other:?}"),
    };
    let open = |mode| {
        let s = connect(mode, Arc::new(Sink::default()));
        rpc(
            &s,
            Request::OpenRepo {
                path: "/home/dev/repos/git".into(),
            },
        );
        s
    };
    let (a, b) = (open(ConnectMode::Agent), open(ConnectMode::Agentless));
    let refs = |s: &Session| match rpc(s, Request::Refs) {
        Response::Refs { refs } => refs,
        other => panic!("{other:?}"),
    };
    let (ra, rb) = (refs(&a), refs(&b));
    assert_eq!(ra.local, rb.local);
    assert_eq!(ra.remotes, rb.remotes);
    assert_eq!(ra.stashes, rb.stashes);
    assert_eq!(ra.tags.len(), rb.tags.len());
    for (i, (x, y)) in ra.tags.iter().zip(&rb.tags).enumerate() {
        assert_eq!(x, y, "tag #{i}");
    }
    assert_eq!(ra.head, rb.head);
    for order in [
        GraphOrder::Topo,
        GraphOrder::CommitDate,
        GraphOrder::AuthorDate,
    ] {
        if order != GraphOrder::Topo {
            for s in [&a, &b] {
                rpc(s, Request::SetGraphOrder { order });
            }
        }
        for offset in [0, 1000, 40_000, 80_000] {
            let (ta, ra, ca) = page(&a, offset);
            let (tb, rb, cb) = page(&b, offset);
            assert_eq!(ta, tb);
            assert_eq!(ca, cb, "{order:?}: laneColors at {offset}");
            assert_eq!(ra.len(), rb.len());
            for (x, y) in ra.iter().zip(&rb) {
                assert_eq!(x, y, "{order:?}: row {} at page {offset}", x.sha);
            }
        }
    }
    a.disconnect_blocking(Duration::from_secs(5));
    b.disconnect_blocking(Duration::from_secs(5));
}

/// Auto mode: an agent that works is used; no bundled program for the server
/// (`noarch`) or an installed binary that does not run (`noexec`) falls back
/// to agentless in the same ssh session.
#[test]
#[ignore]
fn live_auto_mode_falls_back() {
    let hello_version = |s: &Session| match s.meta().hello {
        Some(ratatosk_protocol::ServerMsg::Hello { server_version, .. }) => server_version,
        other => panic!("{other:?}"),
    };
    // the agent (bundled binary available)
    let s = connect(ConnectMode::Auto, Arc::new(Sink::default()));
    assert_ne!(hello_version(&s), "agentless");
    s.disconnect_blocking(Duration::from_secs(5));

    let v = format!("0.0.0-agentless-test-{}", std::process::id());
    let dir = format!("/home/dev/.ratatosk/bin/{v}");
    // noarch: nothing installed and nothing to upload
    let mut opts = ConnectOptions::new(TARGET);
    opts.mode = ConnectMode::Auto;
    opts.version = v.clone();
    opts.server_dirs = vec![];
    let s = session::connect(opts, Arc::new(Sink::default()))
        .expect("connect")
        .session;
    assert_eq!(hello_version(&s), "agentless");
    assert!(s.ping(Duration::from_secs(10)).is_ok());
    s.disconnect_blocking(Duration::from_secs(5));

    // noexec: an installed binary that cannot run
    remote(&format!(
        "mkdir -p {dir} && printf '#!/bin/sh\nexit 126\n' > {dir}/ratatosk && chmod 755 {dir}/ratatosk"
    ));
    let mut opts = ConnectOptions::new(TARGET);
    opts.mode = ConnectMode::Auto;
    opts.version = v.clone();
    opts.server_dirs = vec![];
    let s = session::connect(opts, Arc::new(Sink::default()))
        .expect("connect")
        .session;
    assert_eq!(hello_version(&s), "agentless");
    match rpc(&s, Request::Home) {
        Response::Home { home, .. } => assert_eq!(home, "/home/dev"),
        other => panic!("{other:?}"),
    }
    s.disconnect_blocking(Duration::from_secs(5));

    // agent mode keeps failing loudly on the same server
    let mut opts = ConnectOptions::new(TARGET);
    opts.mode = ConnectMode::Agent;
    opts.version = v.clone();
    opts.server_dirs = vec![];
    assert!(session::connect(opts, Arc::new(Sink::default())).is_err());
    remote(&format!("rm -rf {dir}"));
}
