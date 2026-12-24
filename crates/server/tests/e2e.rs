//! End-to-end: spawns `ratatosk serve`, speaks the protocol, and checks the
//! answers against real git repositories built in temp directories.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use ratatosk_protocol::*;

// ───────────────────────── harness ─────────────────────────

struct Env {
    _dir: tempfile::TempDir,
    base: PathBuf,
    gitconfig: PathBuf,
}

impl Env {
    fn new() -> Env {
        let dir = tempfile::tempdir().unwrap();
        let base = std::fs::canonicalize(dir.path()).unwrap();
        let base = strip_verbatim(base);
        let gitconfig = base.join("gitconfig");
        std::fs::write(
            &gitconfig,
            "[user]\n\tname = Test Author\n\temail = author@example.com\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n",
        )
        .unwrap();
        Env {
            _dir: dir,
            base,
            gitconfig,
        }
    }

    fn git_env(&self, c: &mut Command) {
        c.env("GIT_CONFIG_GLOBAL", &self.gitconfig)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_AUTHOR_DATE", "")
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE");
    }

    fn git(&self, dir: &Path, args: &[&str]) -> String {
        let mut c = Command::new("git");
        self.git_env(&mut c);
        let out = c.current_dir(dir).args(args).output().unwrap();
        assert!(
            out.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    }

    fn write(&self, path: &Path, content: &str) {
        if let Some(p) = path.parent() {
            std::fs::create_dir_all(p).unwrap();
        }
        std::fs::write(path, content).unwrap();
    }

    fn serve(&self, extra_env: &[(&str, &str)]) -> Client {
        let mut c = Command::new(env!("CARGO_BIN_EXE_ratatosk"));
        self.git_env(&mut c);
        for (k, v) in extra_env {
            c.env(k, v);
        }
        let mut child = c
            .arg("serve")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        let mut stdout = child.stdout.take().unwrap();
        let (tx, rx) = mpsc::channel();
        std::thread::spawn(move || {
            while let Ok(Some(msg)) = read_frame::<_, ServerMsg>(&mut stdout) {
                if tx.send(msg).is_err() {
                    break;
                }
            }
        });
        let mut cl = Client {
            child,
            stdin: Some(stdin),
            rx,
            next: 1,
            events: Vec::new(),
            progress: Vec::new(),
            early: Default::default(),
        };
        match cl.recv(Duration::from_secs(10)) {
            Some(ServerMsg::Hello {
                protocol,
                server_version,
                arch,
                pid,
                features,
            }) => {
                assert_eq!(protocol, PROTOCOL_VERSION);
                assert_eq!(features, ratatosk_protocol::features());
                assert_eq!(server_version, env!("CARGO_PKG_VERSION"));
                assert_eq!(arch, std::env::consts::ARCH);
                assert_eq!(pid, cl.child.id());
            }
            other => panic!("expected hello first, got {other:?}"),
        }
        cl
    }
}

fn git_version() -> (u32, u32) {
    let out = Command::new("git").arg("--version").output().unwrap();
    let s = String::from_utf8_lossy(&out.stdout).to_string();
    let v = s.split_whitespace().nth(2).unwrap_or("0.0").to_string();
    let mut it = v.split('.').map(|p| p.parse::<u32>().unwrap_or(0));
    (it.next().unwrap_or(0), it.next().unwrap_or(0))
}

fn strip_verbatim(p: PathBuf) -> PathBuf {
    match p.to_str().and_then(|s| s.strip_prefix(r"\\?\")) {
        Some(rest) => PathBuf::from(rest),
        None => p,
    }
}

struct Client {
    child: Child,
    stdin: Option<ChildStdin>,
    rx: mpsc::Receiver<ServerMsg>,
    next: u64,
    events: Vec<Event>,
    progress: Vec<(u64, String)>,
    /// Responses that arrived while waiting for another request.
    early: std::collections::HashMap<u64, RpcResult>,
}

impl Client {
    fn recv(&mut self, t: Duration) -> Option<ServerMsg> {
        self.rx.recv_timeout(t).ok()
    }

    fn send(&mut self, msg: &ClientMsg) {
        write_frame(self.stdin.as_mut().unwrap(), msg).unwrap();
    }

    fn start(&mut self, req: Request) -> u64 {
        let id = self.next;
        self.next += 1;
        self.send(&ClientMsg::Request { id, req });
        id
    }

    fn wait(&mut self, id: u64) -> Result<Response, RpcError> {
        let unwrap = |result: RpcResult| match result {
            RpcResult::Ok { value } => Ok(value),
            RpcResult::Err { error } => Err(error),
        };
        if let Some(result) = self.early.remove(&id) {
            return unwrap(result);
        }
        let deadline = Instant::now() + Duration::from_secs(60);
        while Instant::now() < deadline {
            match self.recv(Duration::from_millis(200)) {
                Some(ServerMsg::Response { id: rid, result }) if rid == id => {
                    return unwrap(result)
                }
                Some(ServerMsg::Response { id: rid, result }) => {
                    self.early.insert(rid, result);
                }
                Some(ServerMsg::Event { event }) => self.events.push(event),
                Some(ServerMsg::Progress { id, line }) => self.progress.push((id, line)),
                Some(other) => panic!("unexpected {other:?}"),
                None => {}
            }
        }
        panic!("no response for request {id}");
    }

    fn call(&mut self, req: Request) -> Result<Response, RpcError> {
        let id = self.start(req);
        self.wait(id)
    }

    fn ok(&mut self, req: Request) -> Response {
        let what = format!("{req:?}");
        self.call(req)
            .unwrap_or_else(|e| panic!("{what} failed: {e}"))
    }

    fn done(&mut self, req: Request) {
        match self.ok(req) {
            Response::Done { .. } => {}
            other => panic!("expected done, got {other:?}"),
        }
    }

    fn open(&mut self, path: &Path) -> RepoInfo {
        match self.ok(Request::OpenRepo {
            path: path.to_string_lossy().into_owned(),
        }) {
            Response::Repo { info } => info,
            other => panic!("{other:?}"),
        }
    }

    fn log(&mut self) -> Vec<GraphRow> {
        match self.ok(Request::Log {
            offset: 0,
            limit: 10_000,
            compact: false,
        }) {
            Response::Log {
                rows,
                total,
                offset,
                lane_colors: None,
            } => {
                assert_eq!(offset, 0);
                assert_eq!(total as usize, rows.len());
                rows
            }
            other => panic!("{other:?}"),
        }
    }

    fn refs(&mut self) -> Refs {
        match self.ok(Request::Refs) {
            Response::Refs { refs } => refs,
            other => panic!("{other:?}"),
        }
    }

    fn status(&mut self) -> Status {
        match self.ok(Request::Status) {
            Response::Status { status } => status,
            other => panic!("{other:?}"),
        }
    }

    fn diff(&mut self, target: DiffTarget, path: &str) -> FileDiff {
        match self.ok(Request::Diff {
            target,
            path: path.into(),
            ignore_whitespace: false,
        }) {
            Response::Diff { diff } => diff,
            other => panic!("{other:?}"),
        }
    }

    /// Waits for an event matching `pred` (events already received count).
    fn event(&mut self, what: &str, pred: impl Fn(&Event) -> bool) -> Event {
        if let Some(i) = self.events.iter().position(&pred) {
            return self.events.remove(i);
        }
        let deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < deadline {
            match self.recv(Duration::from_millis(100)) {
                Some(ServerMsg::Event { event }) if pred(&event) => return event,
                Some(ServerMsg::Event { event }) => self.events.push(event),
                Some(other) => panic!("unexpected {other:?} while waiting for {what}"),
                None => {}
            }
        }
        panic!("timed out waiting for {what}; got {:?}", self.events);
    }

    fn quiet(&mut self, t: Duration) {
        let deadline = Instant::now() + t;
        while Instant::now() < deadline {
            if let Some(ServerMsg::Event { event }) = self.recv(Duration::from_millis(50)) {
                self.events.push(event);
            }
        }
        self.events.clear();
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// A repository with history:
///
/// ```text
/// * merge feature (main)        tag v1 on c2 (annotated)
/// |\
/// | * f2 (feature)
/// | * f1
/// * | c3
/// |/
/// * c2
/// * c1
/// ```
fn sample_repo(env: &Env) -> PathBuf {
    let r = env.base.join("repo with space");
    std::fs::create_dir_all(&r).unwrap();
    env.git(&r, &["init", "-q"]);
    env.write(&r.join("a.txt"), "one\ntwo\nthree\n");
    env.git(&r, &["add", "."]);
    env.git(&r, &["commit", "-q", "-m", "c1"]);
    env.write(&r.join("b.txt"), "bee\n");
    env.git(&r, &["add", "."]);
    env.git(&r, &["commit", "-q", "-m", "c2"]);
    env.git(&r, &["tag", "-a", "v1", "-m", "version one"]);
    env.git(&r, &["checkout", "-q", "-b", "feature"]);
    env.write(&r.join("f.txt"), "f1\n");
    env.git(&r, &["add", "."]);
    env.git(&r, &["commit", "-q", "-m", "f1"]);
    env.write(&r.join("f.txt"), "f1\nf2\n");
    env.git(&r, &["commit", "-q", "-am", "f2"]);
    env.git(&r, &["checkout", "-q", "main"]);
    env.write(&r.join("a.txt"), "one\ntwo\nthree\nfour\n");
    env.git(&r, &["commit", "-q", "-am", "c3"]);
    env.git(&r, &["merge", "-q", "--no-ff", "--no-edit", "feature"]);
    r
}

fn kinds(fs: &[FileChange]) -> Vec<(String, ChangeKind)> {
    let mut v: Vec<(String, ChangeKind)> = fs.iter().map(|f| (f.path.clone(), f.kind)).collect();
    v.sort_by(|a, b| a.0.cmp(&b.0));
    v
}

// ───────────────────────── tests ─────────────────────────

#[test]
fn version_flag_and_usage() {
    let out = Command::new(env!("CARGO_BIN_EXE_ratatosk"))
        .arg("--version")
        .output()
        .unwrap();
    assert!(out.status.success());
    assert!(String::from_utf8_lossy(&out.stdout).contains(env!("CARGO_PKG_VERSION")));
    let out = Command::new(env!("CARGO_BIN_EXE_ratatosk"))
        .arg("bogus")
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(2));
}

#[test]
fn hello_ping_errors_and_eof() {
    let env = Env::new();
    let mut c = env.serve(&[]);
    assert_eq!(c.ok(Request::Ping), Response::Pong);
    assert_eq!(c.call(Request::Refs).unwrap_err().code, ErrorCode::NoRepo);
    assert_eq!(c.call(Request::Status).unwrap_err().code, ErrorCode::NoRepo);
    let missing = env.base.join("missing");
    assert_eq!(
        c.call(Request::OpenRepo {
            path: missing.to_string_lossy().into()
        })
        .unwrap_err()
        .code,
        ErrorCode::NotFound
    );
    let plain = env.base.join("plain");
    std::fs::create_dir_all(&plain).unwrap();
    // a temp dir is normally not inside any repository
    if let Err(e) = c.call(Request::OpenRepo {
        path: plain.to_string_lossy().into(),
    }) {
        assert_eq!(e.code, ErrorCode::NotARepo);
    }

    // a request the server cannot decode is answered under its id
    let body = br#"{"type":"request","id":77,"req":{"type":"fromTheFuture"}}"#;
    let w = c.stdin.as_mut().unwrap();
    w.write_all(&(body.len() as u32).to_le_bytes()).unwrap();
    w.write_all(body).unwrap();
    w.flush().unwrap();
    assert_eq!(c.wait(77).unwrap_err().code, ErrorCode::BadRequest);
    assert_eq!(c.ok(Request::Ping), Response::Pong);

    // stdin EOF ends the process
    drop(c.stdin.take());
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(st) = c.child.try_wait().unwrap() {
            assert!(st.success());
            break;
        }
        assert!(Instant::now() < deadline, "server did not exit on EOF");
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn silent_client_times_out() {
    let env = Env::new();
    // a client that keeps talking stays connected past the timeout
    let mut c = env.serve(&[("RATATOSK_IDLE_TIMEOUT", "1")]);
    let t0 = Instant::now();
    while t0.elapsed() < Duration::from_millis(2500) {
        assert_eq!(c.ok(Request::Ping), Response::Pong);
        std::thread::sleep(Duration::from_millis(300));
    }
    assert!(
        c.child.try_wait().unwrap().is_none(),
        "server left a live client"
    );

    // one that goes quiet (stdin still open, as on a dead network) is left
    let silent = Instant::now();
    let deadline = silent + Duration::from_secs(10);
    let status = loop {
        if let Some(st) = c.child.try_wait().unwrap() {
            break st;
        }
        assert!(
            Instant::now() < deadline,
            "server did not give up on a silent client"
        );
        std::thread::sleep(Duration::from_millis(20));
    };
    assert!(status.success());
    assert!(
        silent.elapsed() >= Duration::from_millis(500),
        "exited too early"
    );
    assert!(c.stdin.is_some(), "stdin stayed open");
}

#[cfg(unix)]
#[test]
fn stopped_server_keeps_a_live_client() {
    // A server stopped longer than its idle timeout (SIGSTOP, a paused VM)
    // must read the pings that queued up meanwhile instead of exiting.
    let env = Env::new();
    let mut c = env.serve(&[("RATATOSK_IDLE_TIMEOUT", "1")]);
    assert_eq!(c.ok(Request::Ping), Response::Pong);
    let pid = c.child.id().to_string();
    let signal = |sig: &str| {
        let st = Command::new("kill").args([sig, &pid]).status().unwrap();
        assert!(st.success(), "kill {sig}");
    };
    signal("-STOP");
    let id = c.start(Request::Ping);
    std::thread::sleep(Duration::from_millis(3500));
    signal("-CONT");
    assert_eq!(c.wait(id).unwrap(), Response::Pong);
    std::thread::sleep(Duration::from_millis(300));
    assert_eq!(c.ok(Request::Ping), Response::Pong);
    assert!(
        c.child.try_wait().unwrap().is_none(),
        "server exited after being resumed"
    );
}

#[test]
fn home_and_list_dir() {
    let env = Env::new();
    let mut c = env.serve(&[]);
    match c.ok(Request::Home) {
        Response::Home { home, .. } => assert!(!home.is_empty()),
        other => panic!("{other:?}"),
    }
    let r = sample_repo(&env);
    let _ = r;
    match c.ok(Request::ListDir {
        path: env.base.to_string_lossy().into(),
    }) {
        Response::Dir { entries, .. } => {
            let e = entries
                .iter()
                .find(|e| e.name == "repo with space")
                .unwrap();
            assert!(e.is_dir && e.is_repo);
            let g = entries.iter().find(|e| e.name == "gitconfig").unwrap();
            assert!(!g.is_dir && !g.is_repo);
            assert!(entries[0].is_dir, "directories come first");
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn graph_refs_detail_search() {
    let env = Env::new();
    let r = sample_repo(&env);
    // a remote with main pushed before c3/merge, so main is ahead by 4
    let remote = env.base.join("remote.git");
    env.git(
        &env.base,
        &["init", "-q", "--bare", remote.to_str().unwrap()],
    );
    env.git(&r, &["remote", "add", "origin", remote.to_str().unwrap()]);
    env.git(&r, &["push", "-q", "origin", "v1^{commit}:refs/heads/main"]);
    env.git(&r, &["fetch", "-q", "origin"]);
    env.git(&r, &["branch", "-u", "origin/main", "main"]);
    // a stash is not a graph tip
    env.write(&r.join("a.txt"), "dirty\n");
    env.git(&r, &["stash", "push", "-q", "-m", "wip stuff"]);

    let mut c = env.serve(&[]);
    let info = c.open(&r.join("a.txt").parent().unwrap().join("."));
    assert_eq!(info.name, "repo with space");
    assert_eq!(info.head_branch.as_deref(), Some("main"));
    assert_eq!(info.commit_count, 6);
    assert_eq!(info.file_count, 3);
    assert!(info.watch_mode == "inotify" || info.watch_mode == "poll");

    let rows = c.log();
    let summaries: Vec<&str> = rows.iter().map(|r| r.summary.as_str()).collect();
    assert_eq!(summaries[0], "Merge branch 'feature'");
    assert_eq!(summaries.len(), 6);
    assert_eq!(*summaries.last().unwrap(), "c1");
    // children before parents
    for (i, row) in rows.iter().enumerate() {
        for p in &row.parents {
            let pi = rows.iter().position(|r| &r.sha == p).unwrap();
            assert!(pi > i, "{} listed after its parent", row.summary);
        }
    }
    let merge = &rows[0];
    assert_eq!(merge.parents.len(), 2);
    assert_eq!(merge.lane, 0);
    assert_eq!(merge.down.len(), 2, "merge has two edges: {:?}", merge.down);
    let chips: Vec<(&str, RefKind)> = merge
        .refs
        .iter()
        .map(|l| (l.name.as_str(), l.kind))
        .collect();
    assert_eq!(chips, vec![("main", RefKind::Head)]);
    let c2 = rows.iter().find(|r| r.summary == "c2").unwrap();
    let chips: Vec<(&str, RefKind)> = c2.refs.iter().map(|l| (l.name.as_str(), l.kind)).collect();
    assert_eq!(
        chips,
        vec![("origin/main", RefKind::Remote), ("v1", RefKind::Tag)]
    );
    assert!(rows
        .iter()
        .all(|r| r.color < 8 && r.short.len() == 7 && r.sha.starts_with(&r.short)));
    assert!(rows
        .iter()
        .all(|r| r.author == "Test Author" && r.email == "author@example.com"));

    // paging
    match c.ok(Request::Log {
        offset: 4,
        limit: 10,
        compact: false,
    }) {
        Response::Log {
            total,
            offset,
            rows: page,
            lane_colors: None,
        } => {
            assert_eq!((total, offset, page.len()), (6, 4, 2));
            assert_eq!(page[0], rows[4]);
        }
        other => panic!("{other:?}"),
    }
    // compact pages expand back to the full rows, from any offset
    for start in 0..6u32 {
        match c.ok(Request::Log {
            offset: start,
            limit: 3,
            compact: true,
        }) {
            Response::Log {
                rows: page,
                lane_colors: Some(colors),
                ..
            } => {
                let compact: Vec<(u16, &[Segment], &[u16])> = page
                    .iter()
                    .map(|r| (r.lane, r.down.as_slice(), r.bends.as_slice()))
                    .collect();
                let full = expand_compact_downs(&colors, &compact);
                let want = &rows[start as usize..(start as usize + 3).min(6)];
                assert_eq!(page.len(), want.len());
                for ((got, down), want) in page.iter().zip(full).zip(want) {
                    assert_eq!(down, want.down, "page at {start}");
                    assert_eq!(got.sha, want.sha);
                }
            }
            other => panic!("{other:?}"),
        }
    }
    match c.ok(Request::Log {
        offset: 100,
        limit: 10,
        compact: false,
    }) {
        Response::Log { rows, .. } => assert!(rows.is_empty()),
        other => panic!("{other:?}"),
    }

    let refs = c.refs();
    assert_eq!(refs.head.as_deref(), Some("main"));
    let main = refs.local.iter().find(|b| b.name == "main").unwrap();
    assert!(main.is_head);
    assert_eq!(main.upstream.as_deref(), Some("origin/main"));
    assert_eq!((main.ahead, main.behind), (4, 0));
    assert_eq!(main.color, rows[0].color);
    let feature = refs.local.iter().find(|b| b.name == "feature").unwrap();
    assert!(!feature.is_head && feature.upstream.is_none());
    assert_eq!(refs.remotes.len(), 1);
    assert_eq!(refs.remotes[0].name, "origin");
    assert_eq!(
        refs.remotes[0].url.as_deref(),
        Some(remote.to_str().unwrap())
    );
    assert_eq!(
        refs.remotes[0]
            .branches
            .iter()
            .map(|b| b.name.as_str())
            .collect::<Vec<_>>(),
        vec!["origin/main"]
    );
    assert_eq!(refs.tags.len(), 1);
    assert_eq!(refs.tags[0].name, "v1");
    assert_eq!(
        refs.tags[0].sha, c2.sha,
        "annotated tags are peeled to the commit"
    );
    assert_eq!(refs.stashes.len(), 1);
    assert_eq!(refs.stashes[0].index, 0);
    assert!(refs.stashes[0].message.contains("wip stuff"));
    assert!(
        rows.iter().all(|r| r.sha != refs.stashes[0].sha),
        "stash is not in the graph"
    );

    // find / search
    assert_eq!(
        c.ok(Request::FindCommit {
            sha: c2.sha.clone()
        }),
        Response::Found {
            row: rows.iter().position(|r| r.sha == c2.sha).map(|r| r as u32)
        }
    );
    assert!(matches!(
        c.ok(Request::FindCommit {
            sha: c2.sha[..8].to_string()
        }),
        Response::Found { row: Some(_) }
    ));
    assert_eq!(
        c.ok(Request::FindCommit {
            sha: "0000000".into()
        }),
        Response::Found { row: None }
    );
    match c.ok(Request::Search {
        query: "F1".into(),
        limit: 10,
    }) {
        Response::SearchHits { rows: hits } => {
            assert_eq!(hits.len(), 1);
            assert_eq!(rows[hits[0] as usize].summary, "f1");
        }
        other => panic!("{other:?}"),
    }
    match c.ok(Request::Search {
        query: "author@example".into(),
        limit: 3,
    }) {
        Response::SearchHits { rows: hits } => assert_eq!(hits, vec![0, 1, 2]),
        other => panic!("{other:?}"),
    }

    // detail
    let f2 = rows.iter().find(|r| r.summary == "f2").unwrap();
    match c.ok(Request::CommitDetail {
        sha: f2.sha.clone(),
    }) {
        Response::CommitDetail { detail } => {
            assert_eq!(detail.message, "f2");
            assert_eq!(detail.committer, "Test Author");
            assert_eq!(detail.files.len(), 1);
            assert_eq!(detail.files[0].path, "f.txt");
            assert_eq!(detail.files[0].kind, ChangeKind::Modified);
            assert_eq!(
                (detail.files[0].added, detail.files[0].removed),
                (Some(1), Some(0))
            );
        }
        other => panic!("{other:?}"),
    }
    let c1 = rows.last().unwrap();
    match c.ok(Request::CommitDetail {
        sha: c1.sha.clone(),
    }) {
        Response::CommitDetail { detail } => {
            assert!(detail.parents.is_empty());
            assert_eq!(
                kinds(&detail.files),
                vec![("a.txt".into(), ChangeKind::Added)]
            );
        }
        other => panic!("{other:?}"),
    }
    let d = c.diff(
        DiffTarget::Commit {
            sha: c1.sha.clone(),
        },
        "a.txt",
    );
    assert_eq!(d.hunks.len(), 1);
    assert_eq!(d.hunks[0].lines.len(), 3);
    assert_eq!(
        c.call(Request::CommitDetail {
            sha: "1".repeat(40)
        })
        .unwrap_err()
        .code,
        ErrorCode::NotFound
    );
    assert_eq!(
        c.call(Request::CommitDetail {
            sha: "nothex".into()
        })
        .unwrap_err()
        .code,
        ErrorCode::BadRequest
    );
}

#[test]
fn status_with_renames_unicode_and_spaces() {
    let env = Env::new();
    let r = sample_repo(&env);
    env.write(&r.join("dir name/한글 파일.txt"), "x\ny\n");
    env.write(
        &r.join("old name.txt"),
        "content that is long enough to be detected as a rename\n",
    );
    env.git(&r, &["add", "."]);
    env.git(&r, &["commit", "-q", "-m", "more files"]);
    env.git(&r, &["mv", "old name.txt", "new name.txt"]);
    env.write(&r.join("dir name/한글 파일.txt"), "x\ny\nz\n");
    env.write(&r.join("untracked 새 파일.md"), "1\n2\n3\n");
    std::fs::remove_file(r.join("b.txt")).unwrap();
    env.write(&r.join("f.txt"), "staged\n");
    env.git(&r, &["add", "f.txt"]);
    env.write(&r.join("f.txt"), "staged\nand unstaged\n");

    let mut c = env.serve(&[]);
    c.open(&r);
    let s = c.status();
    assert_eq!(s.branch.as_deref(), Some("main"));
    assert_eq!(s.operation, None);
    let rename = s
        .staged
        .iter()
        .find(|f| f.kind == ChangeKind::Renamed)
        .unwrap();
    assert_eq!(rename.path, "new name.txt");
    assert_eq!(rename.old_path.as_deref(), Some("old name.txt"));
    assert_eq!(
        kinds(&s.staged),
        vec![
            ("f.txt".into(), ChangeKind::Modified),
            ("new name.txt".into(), ChangeKind::Renamed)
        ]
    );
    assert_eq!(
        kinds(&s.unstaged),
        vec![
            ("b.txt".into(), ChangeKind::Deleted),
            ("dir name/한글 파일.txt".into(), ChangeKind::Modified),
            ("f.txt".into(), ChangeKind::Modified),
            ("untracked 새 파일.md".into(), ChangeKind::Untracked),
        ]
    );
    let get = |v: &[FileChange], p: &str| {
        v.iter()
            .find(|f| f.path == p)
            .map(|f| (f.added, f.removed))
            .unwrap()
    };
    assert_eq!(
        get(&s.unstaged, "dir name/한글 파일.txt"),
        (Some(1), Some(0))
    );
    assert_eq!(get(&s.unstaged, "untracked 새 파일.md"), (Some(3), Some(0)));
    assert_eq!(get(&s.unstaged, "b.txt"), (Some(0), Some(1)));
    assert_eq!(get(&s.staged, "f.txt"), (Some(1), Some(2)));

    let d = c.diff(DiffTarget::Staged, "new name.txt");
    assert_eq!(d.old_path.as_deref(), Some("old name.txt"));
    let d = c.diff(DiffTarget::Unstaged, "untracked 새 파일.md");
    assert_eq!(d.hunks.len(), 1);
    assert!(d.hunks[0].lines.iter().all(|l| l.kind == LineKind::Add));
    let d = c.diff(DiffTarget::Unstaged, "dir name/한글 파일.txt");
    assert_eq!(d.hunks[0].lines.last().unwrap().text, "z");
    assert_eq!(
        c.call(Request::Diff {
            target: DiffTarget::Unstaged,
            path: "../escape".into(),
            ignore_whitespace: false
        })
        .unwrap_err()
        .code,
        ErrorCode::BadRequest
    );
}

#[test]
fn hunk_staging_round_trip() {
    let env = Env::new();
    let r = env.base.join("hunks");
    std::fs::create_dir_all(&r).unwrap();
    env.git(&r, &["init", "-q"]);
    let original: String = (1..=30).map(|i| format!("line {i}\n")).collect();
    env.write(&r.join("f.txt"), &original);
    env.git(&r, &["add", "."]);
    env.git(&r, &["commit", "-q", "-m", "base"]);
    let edited = original
        .replace("line 2\n", "line two\n")
        .replace("line 28\n", "line twenty-eight\nextra\n");
    env.write(&r.join("f.txt"), &edited);

    let mut c = env.serve(&[]);
    c.open(&r);
    let d = c.diff(DiffTarget::Unstaged, "f.txt");
    assert_eq!(d.hunks.len(), 2);
    assert_eq!(d.hunks[1].new_start, 25);

    // stage only the second hunk
    c.done(Request::StageHunk {
        path: "f.txt".into(),
        hunk: 1,
        reverse: false,
        hunk_id: None,
    });
    let staged = c.diff(DiffTarget::Staged, "f.txt");
    assert_eq!(staged.hunks.len(), 1);
    assert!(staged.hunks[0]
        .lines
        .iter()
        .any(|l| l.text == "line twenty-eight"));
    let unstaged = c.diff(DiffTarget::Unstaged, "f.txt");
    assert_eq!(unstaged.hunks.len(), 1);
    assert!(unstaged.hunks[0].lines.iter().any(|l| l.text == "line two"));
    // the work tree is untouched
    assert_eq!(std::fs::read_to_string(r.join("f.txt")).unwrap(), edited);

    // unstage it again
    c.done(Request::StageHunk {
        path: "f.txt".into(),
        hunk: 0,
        reverse: true,
        hunk_id: None,
    });
    assert!(c.diff(DiffTarget::Staged, "f.txt").hunks.is_empty());
    assert_eq!(c.diff(DiffTarget::Unstaged, "f.txt").hunks.len(), 2);

    assert_eq!(
        c.call(Request::StageHunk {
            path: "f.txt".into(),
            hunk: 9,
            reverse: false,
            hunk_id: None
        })
        .unwrap_err()
        .code,
        ErrorCode::NotFound
    );

    // whole-file stage / unstage
    c.done(Request::Stage {
        paths: vec!["f.txt".into()],
    });
    assert_eq!(c.status().staged.len(), 1);
    c.done(Request::Unstage {
        paths: vec!["f.txt".into()],
    });
    let s = c.status();
    assert!(s.staged.is_empty());
    assert_eq!(s.unstaged.len(), 1);

    // paths are literal: "s[ab].txt" is a file name, not a glob for sa.txt / sb.txt
    #[cfg(unix)]
    {
        env.write(&r.join("s[ab].txt"), "lit\n");
        env.write(&r.join("sa.txt"), "glob victim\n");
        c.done(Request::Stage {
            paths: vec!["s[ab].txt".into()],
        });
        assert_eq!(
            kinds(&c.status().staged),
            vec![("s[ab].txt".into(), ChangeKind::Added)]
        );
        c.done(Request::Unstage {
            paths: vec!["s[ab].txt".into()],
        });
        c.done(Request::Discard {
            paths: vec!["s[ab].txt".into()],
        });
        assert!(r.join("sa.txt").exists() && !r.join("s[ab].txt").exists());
        std::fs::remove_file(r.join("sa.txt")).unwrap();
    }

    // untracked file: hunk 0 stages the file
    env.write(&r.join("new.txt"), "a\nb\n");
    c.done(Request::StageHunk {
        path: "new.txt".into(),
        hunk: 0,
        reverse: false,
        hunk_id: None,
    });
    assert_eq!(
        kinds(&c.status().staged),
        vec![("new.txt".into(), ChangeKind::Added)]
    );
    // and unstaging that hunk removes it from the index again
    c.done(Request::StageHunk {
        path: "new.txt".into(),
        hunk: 0,
        reverse: true,
        hunk_id: None,
    });
    assert!(c.status().staged.is_empty());
}

#[test]
fn unstage_in_repo_without_commits() {
    let env = Env::new();
    let r = env.base.join("fresh");
    std::fs::create_dir_all(&r).unwrap();
    env.git(&r, &["init", "-q"]);
    env.write(&r.join("a.txt"), "a\n");
    let mut c = env.serve(&[]);
    let info = c.open(&r);
    assert_eq!(info.commit_count, 0);
    assert!(c.log().is_empty());
    c.done(Request::Stage {
        paths: vec!["a.txt".into()],
    });
    assert_eq!(
        kinds(&c.status().staged),
        vec![("a.txt".into(), ChangeKind::Added)]
    );
    c.done(Request::Unstage {
        paths: vec!["a.txt".into()],
    });
    let s = c.status();
    assert!(s.staged.is_empty());
    assert_eq!(
        kinds(&s.unstaged),
        vec![("a.txt".into(), ChangeKind::Untracked)]
    );
    c.done(Request::Stage {
        paths: vec!["a.txt".into()],
    });
    c.done(Request::Commit {
        message: "first".into(),
        amend: false,
        sign_off: false,
        no_verify: false,
        sign: None,
    });
    c.event("RefsChanged after first commit", |e| {
        matches!(e, Event::RefsChanged { total: 1 })
    });
    assert_eq!(c.log()[0].summary, "first");
}

#[test]
fn discard_commit_amend_branches_checkout() {
    let env = Env::new();
    let r = sample_repo(&env);
    let mut c = env.serve(&[]);
    c.open(&r);

    env.write(&r.join("a.txt"), "garbage\n");
    env.write(&r.join("junk dir/x.txt"), "x\n");
    env.write(&r.join("junk.txt"), "x\n");
    c.done(Request::Discard {
        paths: vec!["a.txt".into(), "junk dir".into(), "junk.txt".into()],
    });
    assert_eq!(
        std::fs::read_to_string(r.join("a.txt")).unwrap(),
        "one\ntwo\nthree\nfour\n"
    );
    assert!(!r.join("junk dir").exists() && !r.join("junk.txt").exists());
    assert!(c.status().unstaged.is_empty());
    assert_eq!(
        c.call(Request::Discard {
            paths: vec!["../../etc".into()]
        })
        .unwrap_err()
        .code,
        ErrorCode::BadRequest
    );

    // commit, then amend with a new message
    env.write(&r.join("n.txt"), "n\n");
    c.done(Request::Stage {
        paths: vec!["n.txt".into()],
    });
    assert_eq!(
        c.call(Request::Commit {
            message: "  ".into(),
            amend: false,
            sign_off: false,
            no_verify: false,
            sign: None,
        })
        .unwrap_err()
        .code,
        ErrorCode::BadRequest
    );
    c.done(Request::Commit {
        message: "add n\n\nwith body".into(),
        amend: false,
        sign_off: false,
        no_verify: false,
        sign: None,
    });
    let total = c.log().len();
    assert_eq!(head_summary(&mut c), "add n");
    c.done(Request::Commit {
        message: "add n (amended)".into(),
        amend: true,
        sign_off: false,
        no_verify: false,
        sign: None,
    });
    let rows = c.log();
    assert_eq!(rows.len(), total);
    assert_eq!(head_summary(&mut c), "add n (amended)");
    c.done(Request::Commit {
        message: String::new(),
        amend: true,
        sign_off: false,
        no_verify: false,
        sign: None,
    });
    assert_eq!(head_summary(&mut c), "add n (amended)");

    // branches
    c.done(Request::CreateBranch {
        name: "topic".into(),
        start: Some("v1".into()),
        checkout: false,
    });
    c.done(Request::RenameBranch {
        from: "topic".into(),
        to: "topic2".into(),
    });
    let refs = c.refs();
    assert!(refs.local.iter().any(|b| b.name == "topic2"));
    assert!(!refs.local.iter().any(|b| b.name == "topic"));
    c.done(Request::Checkout {
        branch: "topic2".into(),
    });
    assert_eq!(c.status().branch.as_deref(), Some("topic2"));
    let rows = c.log();
    let head_row = rows
        .iter()
        .find(|r| r.refs.iter().any(|l| l.kind == RefKind::Head))
        .unwrap();
    assert_eq!(head_row.summary, "c2");
    assert_eq!(
        c.call(Request::DeleteBranch {
            name: "topic2".into(),
            force: false
        })
        .unwrap_err()
        .code,
        ErrorCode::GitFailed
    );
    c.done(Request::Checkout {
        branch: "main".into(),
    });
    c.done(Request::DeleteBranch {
        name: "topic2".into(),
        force: false,
    });
    c.done(Request::CreateBranch {
        name: "co".into(),
        start: None,
        checkout: true,
    });
    assert_eq!(c.status().branch.as_deref(), Some("co"));
    // feature is not merged into co? it is (merge); force-delete an unmerged one
    c.done(Request::Checkout {
        branch: "v1".into(),
    });
    let rows = c.log();
    assert!(rows.iter().any(|r| r
        .refs
        .iter()
        .any(|l| l.name == "HEAD" && l.kind == RefKind::Head)));
    assert_eq!(c.status().branch, None);
    assert_eq!(
        c.call(Request::Checkout {
            branch: "--force".into()
        })
        .unwrap_err()
        .code,
        ErrorCode::BadRequest
    );
    assert_eq!(
        c.call(Request::Checkout {
            branch: "no-such-branch".into()
        })
        .unwrap_err()
        .code,
        ErrorCode::GitFailed
    );
}

#[test]
fn merge_conflict_and_stash() {
    let env = Env::new();
    let r = sample_repo(&env);
    env.git(&r, &["checkout", "-q", "-b", "other", "v1"]);
    env.write(&r.join("a.txt"), "one\nTWO\nthree\n");
    env.git(&r, &["commit", "-q", "-am", "other edit"]);
    env.git(&r, &["checkout", "-q", "main"]);
    env.write(&r.join("a.txt"), "one\nzwei\nthree\nfour\n");
    env.git(&r, &["commit", "-q", "-am", "main edit"]);

    let mut c = env.serve(&[]);
    c.open(&r);
    let err = c
        .call(Request::Merge {
            branch: "other".into(),
            mode: Default::default(),
        })
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Conflict, "{err:?}");
    assert!(err.message.contains("a.txt"));
    let s = c.status();
    assert_eq!(s.operation.as_deref(), Some("merge"));
    assert_eq!(
        kinds(&s.unstaged),
        vec![("a.txt".into(), ChangeKind::Conflicted)]
    );
    env.git(&r, &["merge", "--abort"]);

    // stash save / apply / pop / drop
    env.write(&r.join("a.txt"), "stashed change\n");
    env.write(&r.join("u.txt"), "untracked\n");
    c.done(Request::StashSave {
        message: Some("first".into()),
        include_untracked: true,
        paths: None,
    });
    assert!(!r.join("u.txt").exists());
    assert!(c.status().unstaged.is_empty());
    let refs = c.refs();
    assert_eq!(refs.stashes.len(), 1);
    assert!(refs.stashes[0].message.contains("first"));
    c.done(Request::StashApply {
        index: 0,
        sha: None,
    });
    assert!(r.join("u.txt").exists());
    assert_eq!(c.refs().stashes.len(), 1);
    c.done(Request::Discard {
        paths: vec!["a.txt".into(), "u.txt".into()],
    });
    c.done(Request::StashPop {
        index: 0,
        sha: None,
    });
    assert_eq!(c.refs().stashes.len(), 0);
    c.done(Request::StashSave {
        message: None,
        include_untracked: true,
        paths: None,
    });
    assert_eq!(c.refs().stashes.len(), 1);
    c.done(Request::StashDrop {
        index: 0,
        sha: None,
    });
    assert!(c.refs().stashes.is_empty());
    assert_eq!(
        c.call(Request::StashDrop {
            index: 0,
            sha: None
        })
        .unwrap_err()
        .code,
        ErrorCode::NotFound
    );

    // a stash that conflicts on apply
    env.write(&r.join("a.txt"), "version A\n");
    c.done(Request::StashSave {
        message: None,
        include_untracked: false,
        paths: None,
    });
    env.write(&r.join("a.txt"), "version B\n");
    env.git(&r, &["commit", "-q", "-am", "B"]);
    let err = c
        .call(Request::StashPop {
            index: 0,
            sha: None,
        })
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Conflict, "{err:?}");
}

#[test]
fn fetch_pull_push_with_progress() {
    let env = Env::new();
    let r = sample_repo(&env);
    let remote = env.base.join("remote.git");
    env.git(
        &env.base,
        &["init", "-q", "--bare", remote.to_str().unwrap()],
    );
    env.git(&r, &["remote", "add", "origin", remote.to_str().unwrap()]);

    let mut c = env.serve(&[]);
    c.open(&r);
    // push -u creates the upstream
    let id = c.start(Request::Push {
        force: false,
        set_upstream: true,
        tags: false,
        branch: None,
    });
    c.wait(id).unwrap();
    assert!(
        c.progress.iter().any(|(pid, _)| *pid == id),
        "push streamed no progress"
    );
    let main = c
        .refs()
        .local
        .into_iter()
        .find(|b| b.name == "main")
        .unwrap();
    assert_eq!(main.upstream.as_deref(), Some("origin/main"));
    assert_eq!((main.ahead, main.behind), (0, 0));

    // someone else pushes; fetch sees it, pull brings it in
    let other = env.base.join("other clone");
    env.git(
        &env.base,
        &[
            "clone",
            "-q",
            remote.to_str().unwrap(),
            other.to_str().unwrap(),
        ],
    );
    env.write(&other.join("theirs.txt"), "t\n");
    env.git(&other, &["add", "."]);
    env.git(&other, &["commit", "-q", "-m", "theirs"]);
    env.git(&other, &["push", "-q", "origin", "main"]);
    c.done(Request::Fetch {
        remote: None,
        prune: false,
        refspecs: vec![],
        background: false,
    });
    let main = c
        .refs()
        .local
        .into_iter()
        .find(|b| b.name == "main")
        .unwrap();
    assert_eq!((main.ahead, main.behind), (0, 1));
    c.done(Request::Fetch {
        remote: Some("origin".into()),
        prune: false,
        refspecs: vec![],
        background: false,
    });
    c.done(Request::Pull {
        mode: PullMode::Default,
    });
    assert!(r.join("theirs.txt").exists());
    let main = c
        .refs()
        .local
        .into_iter()
        .find(|b| b.name == "main")
        .unwrap();
    assert_eq!((main.ahead, main.behind), (0, 0));

    // a rejected push is a git failure with git's message
    env.write(&other.join("theirs.txt"), "t2\n");
    env.git(&other, &["commit", "-q", "-am", "theirs 2"]);
    env.git(&other, &["push", "-q", "origin", "main"]);
    env.write(&r.join("mine.txt"), "m\n");
    c.done(Request::Stage {
        paths: vec!["mine.txt".into()],
    });
    c.done(Request::Commit {
        message: "mine".into(),
        amend: false,
        sign_off: false,
        no_verify: false,
        sign: None,
    });
    let err = c
        .call(Request::Push {
            force: false,
            set_upstream: false,
            tags: false,
            branch: None,
        })
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::GitFailed);
    assert!(
        err.message.contains("rejected") || err.message.contains("fetch first"),
        "{}",
        err.message
    );
    // After a fetch the lease alone would pass and clobber "theirs 2"; with
    // --force-if-includes (git >= 2.30) the forced push is refused until the
    // fetched commits are integrated.
    c.done(Request::Fetch {
        remote: None,
        prune: false,
        refspecs: vec![],
        background: false,
    });
    let forced = c.call(Request::Push {
        force: true,
        set_upstream: false,
        tags: false,
        branch: None,
    });
    if git_version() >= (2, 30) {
        let err = forced.unwrap_err();
        assert_eq!(err.code, ErrorCode::GitFailed);
        assert!(err.message.contains("rejected"), "{}", err.message);
        c.done(Request::Pull {
            mode: PullMode::Rebase,
        });
        c.done(Request::Push {
            force: false,
            set_upstream: false,
            tags: false,
            branch: None,
        });
    } else {
        forced.unwrap();
    }
    assert_eq!(
        env.git(&other, &["ls-remote", "origin", "refs/heads/main"])
            .split_whitespace()
            .next()
            .map(str::to_string),
        Some(env.git(&r, &["rev-parse", "HEAD"]))
    );

    // checking out a remote-only branch creates a tracking branch
    env.git(
        &other,
        &["push", "-q", "origin", "HEAD:refs/heads/remote-only"],
    );
    c.done(Request::Fetch {
        remote: None,
        prune: false,
        refspecs: vec![],
        background: false,
    });
    c.done(Request::Checkout {
        branch: "origin/remote-only".into(),
    });
    let b = c
        .refs()
        .local
        .into_iter()
        .find(|b| b.name == "remote-only")
        .unwrap();
    assert!(b.is_head);
    assert_eq!(b.upstream.as_deref(), Some("origin/remote-only"));
}

#[cfg(unix)]
#[test]
fn cancel_stops_a_hanging_fetch() {
    let env = Env::new();
    let r = sample_repo(&env);
    env.git(
        &r,
        &["remote", "add", "slow", "ssh://example.invalid/repo.git"],
    );
    env.git(&r, &["config", "core.sshCommand", "sleep 60 #"]);
    let mut c = env.serve(&[]);
    c.open(&r);
    let id = c.start(Request::Fetch {
        remote: Some("slow".into()),
        prune: false,
        refspecs: vec![],
        background: false,
    });
    std::thread::sleep(Duration::from_millis(500));
    let t = Instant::now();
    c.send(&ClientMsg::Cancel { id });
    let err = c.wait(id).unwrap_err();
    assert_eq!(err.code, ErrorCode::Cancelled);
    assert!(
        t.elapsed() < Duration::from_secs(5),
        "cancel took {:?}",
        t.elapsed()
    );
}

#[test]
fn requests_run_concurrently() {
    let env = Env::new();
    let r = sample_repo(&env);
    env.git(
        &r,
        &["remote", "add", "slow", "ssh://example.invalid/repo.git"],
    );
    // a fetch that hangs must not hold up a status
    env.git(&r, &["config", "core.sshCommand", "sleep 30 #"]);
    let mut c = env.serve(&[]);
    c.open(&r);
    let fetch = c.start(Request::Fetch {
        remote: Some("slow".into()),
        prune: false,
        refspecs: vec![],
        background: false,
    });
    std::thread::sleep(Duration::from_millis(300));
    let t = Instant::now();
    c.status();
    assert!(t.elapsed() < Duration::from_secs(5));
    c.send(&ClientMsg::Cancel { id: fetch });
    let _ = c.wait(fetch);
}

#[test]
fn watcher_reports_outside_changes() {
    let env = Env::new();
    let r = sample_repo(&env);
    let mut c = env.serve(&[]);
    let info = c.open(&r);
    assert_eq!(info.watch_mode, "inotify");
    c.quiet(Duration::from_millis(400));

    env.write(&r.join("a.txt"), "edited from a terminal\n");
    let e = c.event("WorkTreeChanged", |e| {
        matches!(e, Event::WorkTreeChanged { .. })
    });
    assert_eq!(
        e,
        Event::WorkTreeChanged {
            paths: vec!["a.txt".into()]
        }
    );

    env.git(&r, &["add", "a.txt"]);
    c.event("IndexChanged", |e| matches!(e, Event::IndexChanged));

    env.git(&r, &["commit", "-q", "-m", "from terminal"]);
    c.event("RefsChanged", |e| {
        matches!(e, Event::RefsChanged { total: 7 })
    });
    assert_eq!(head_summary(&mut c), "from terminal");

    // our own status must not trigger an index event loop
    c.quiet(Duration::from_millis(400));
    c.status();
    c.status();
    std::thread::sleep(Duration::from_millis(600));
    while let Some(m) = c.recv(Duration::from_millis(50)) {
        if let ServerMsg::Event { event } = m {
            assert!(
                !matches!(event, Event::IndexChanged),
                "status caused {event:?}"
            );
        }
    }

    env.git(&r, &["stash", "list"]);
    env.write(&r.join("a.txt"), "to stash\n");
    env.git(&r, &["stash", "push", "-q"]);
    c.event("RefsChanged after stash", |e| {
        matches!(e, Event::RefsChanged { .. })
    });
    assert_eq!(c.refs().stashes.len(), 1);
}

#[test]
fn watcher_falls_back_to_polling() {
    let env = Env::new();
    let r = sample_repo(&env);
    let mut c = env.serve(&[("RATATOSK_MAX_WATCHES", "0")]);
    let info = c.open(&r);
    assert_eq!(info.watch_mode, "poll");
    c.event("WatchDegraded", |e| {
        matches!(e, Event::WatchDegraded { .. })
    });
    env.git(&r, &["commit", "-q", "--allow-empty", "-m", "polled"]);
    c.event("RefsChanged via polling", |e| {
        matches!(e, Event::RefsChanged { total: 7 })
    });
    env.write(&r.join("a.txt"), "x\n");
    env.git(&r, &["add", "a.txt"]);
    c.event("IndexChanged via polling", |e| {
        matches!(e, Event::IndexChanged)
    });
    env.write(
        &r.join("b.txt"),
        "edited in poll mode
",
    );
    c.event(
        "WorkTreeChanged via probe",
        |e| matches!(e, Event::WorkTreeChanged { paths } if paths.iter().any(|p| p == "b.txt")),
    );
}

#[test]
fn commit_detail_caps_file_list() {
    let env = Env::new();
    let r = env.base.join("wide");
    std::fs::create_dir_all(r.join("d")).unwrap();
    env.git(&r, &["init", "-q"]);
    for i in 0..3005 {
        std::fs::write(
            r.join(format!("d/f{i}.txt")),
            "x
",
        )
        .unwrap();
    }
    env.git(&r, &["add", "."]);
    env.git(&r, &["commit", "-q", "-m", "many files"]);
    env.write(
        &r.join("d/f0.txt"),
        "y
",
    );
    env.git(&r, &["commit", "-q", "-am", "one file"]);
    let mut c = env.serve(&[]);
    c.open(&r);
    let rows = c.log();
    match c.ok(Request::CommitDetail {
        sha: rows[1].sha.clone(),
    }) {
        Response::CommitDetail { detail } => {
            assert_eq!(detail.files.len(), 3000);
            assert!(detail.files_truncated);
        }
        other => panic!("{other:?}"),
    }
    match c.ok(Request::CommitDetail {
        sha: rows[0].sha.clone(),
    }) {
        Response::CommitDetail { detail } => {
            assert_eq!(detail.files.len(), 1);
            assert!(!detail.files_truncated);
        }
        other => panic!("{other:?}"),
    }
}

include!("e2e_parts/more.rs");
include!("e2e_parts/history.rs");
include!("e2e_parts/features.rs");
include!("e2e_parts/safety.rs");
include!("e2e_parts/bisect.rs");
include!("e2e_parts/patches.rs");

#[test]
fn code_search_follows_the_graph_filter() {
    let env = Env::new();
    let r = sample_repo(&env);
    env.git(&r, &["checkout", "-q", "-b", "side"]);
    env.write(&r.join("side.txt"), "f1 again\n");
    env.git(&r, &["add", "."]);
    env.git(&r, &["commit", "-q", "-m", "side"]);
    env.git(&r, &["checkout", "-q", "main"]);
    let mut c = env.serve(&[]);
    c.open(&r);
    let search = |c: &mut Client, all: bool| match c.ok(Request::SearchCode {
        query: "f1".into(),
        regex: false,
        ignore_case: false,
        path: None,
        limit: 10,
        all_refs: all,
    }) {
        Response::SearchCodeHits {
            hits,
            truncated,
            timed_out,
            all_refs,
        } => {
            assert!(!truncated && !timed_out);
            assert_eq!(all_refs, all);
            let mut s: Vec<String> = hits.into_iter().map(|h| h.summary).collect();
            s.sort();
            s
        }
        other => panic!("{other:?}"),
    };
    assert_eq!(search(&mut c, false), ["f1", "side"]);
    c.done(Request::SetGraphFilter {
        hidden: vec!["side".into()],
        solo: vec![],
    });
    assert_eq!(search(&mut c, false), ["f1"]);
    assert_eq!(search(&mut c, true), ["f1", "side"]);
}
