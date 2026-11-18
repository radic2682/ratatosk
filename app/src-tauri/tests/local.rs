//! Repositories on this computer: `:local` runs the app exe as `serve` (no ssh).
//! Needs `git` on PATH; builds a throwaway repository under the system temp dir.
//!
//!   cargo test -p ratatosk-app --test local

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ratatosk_app_lib::local::LOCAL_TARGET;
use ratatosk_app_lib::session::{
    self, ConnState, ConnectOptions, ConnectionEvent, Session, SessionSink,
};
use ratatosk_protocol::{Event, RebaseAction, RebaseStep, Request, Response, ServerMsg};

const T: Duration = Duration::from_secs(60);

#[derive(Default)]
struct Sink {
    states: Mutex<Vec<(ConnState, Option<String>)>>,
}

impl SessionSink for Sink {
    fn connection(&self, ev: ConnectionEvent) {
        self.states.lock().unwrap().push((ev.state, ev.detail));
    }
    fn repo_event(&self, _s: &str, _e: Event) {}
    fn progress(&self, _s: &str, _id: u64, _c: Option<&str>, _line: String) {}
}

fn git(dir: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .args(args)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_AUTHOR_NAME", "Tester")
        .env("GIT_AUTHOR_EMAIL", "tester@example.invalid")
        .env("GIT_COMMITTER_NAME", "Tester")
        .env("GIT_COMMITTER_EMAIL", "tester@example.invalid")
        .output()
        .expect("git");
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn temp_repo(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("ratatosk-local-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    git(&dir, &["init", "-q", "-b", "main"]);
    git(&dir, &["config", "core.autocrlf", "false"]);
    dir
}

fn commit(dir: &Path, file: &str, text: &str, msg: &str) {
    std::fs::write(dir.join(file), text).unwrap();
    git(dir, &["add", file]);
    git(dir, &["commit", "-q", "-m", msg]);
}

fn connect(sink: Arc<Sink>) -> Arc<Session> {
    let mut opts = ConnectOptions::new(LOCAL_TARGET);
    opts.local_exe = Some(PathBuf::from(env!("CARGO_BIN_EXE_ratatosk-app")));
    session::connect(opts, sink).expect("local connect").session
}

fn rpc(s: &Session, req: Request) -> Response {
    match s.rpc_blocking(req.clone(), T) {
        Ok(r) => r,
        Err(e) => panic!("{req:?} failed: {e:?}"),
    }
}

#[test]
fn local_session_opens_a_repo_and_follows_changes() {
    let dir = temp_repo("basic");
    commit(&dir, "a.txt", "one\n", "first");
    commit(&dir, "b.txt", "two\n", "second");

    let sink = Arc::new(Sink::default());
    let s = connect(sink.clone());
    assert!(s.local);
    // the server is this app's exe: same version, same protocol, no ssh anywhere
    match s.meta().hello {
        Some(ServerMsg::Hello {
            server_version,
            protocol,
            ..
        }) => {
            assert_eq!(server_version, env!("CARGO_PKG_VERSION"));
            assert_eq!(protocol, ratatosk_protocol::PROTOCOL_VERSION);
        }
        other => panic!("{other:?}"),
    }
    assert!(s.ping(Duration::from_secs(10)).is_ok());
    assert!(s.summary().starts_with("this computer:"));

    // browsing starts at the user profile and marks the repo
    match rpc(
        &s,
        Request::ListDir {
            path: dir.parent().unwrap().to_string_lossy().into_owned(),
        },
    ) {
        Response::Dir { entries, .. } => {
            let me = dir.file_name().unwrap().to_string_lossy();
            assert!(entries.iter().any(|e| e.name == me && e.is_repo));
        }
        other => panic!("{other:?}"),
    }

    // open with a native path (backslashes on Windows) and read it back
    let info = match rpc(
        &s,
        Request::OpenRepo {
            path: dir.to_string_lossy().into_owned(),
        },
    ) {
        Response::Repo { info } => info,
        other => panic!("{other:?}"),
    };
    assert_eq!(info.commit_count, 2);
    assert_eq!(info.head_branch.as_deref(), Some("main"));
    assert_eq!(
        Path::new(&info.root).canonicalize().unwrap(),
        dir.canonicalize().unwrap()
    );
    #[cfg(windows)]
    assert!(
        !info.root.contains('/') && !info.root.starts_with(r"\\?\"),
        "root should be a plain native path: {}",
        info.root
    );

    // a change made outside the app shows up in status
    std::fs::write(dir.join("a.txt"), "one\nchanged\n").unwrap();
    match rpc(&s, Request::Status) {
        Response::Status { status } => {
            assert!(status.unstaged.iter().any(|f| f.path == "a.txt"));
        }
        other => panic!("{other:?}"),
    }

    s.disconnect_blocking(Duration::from_secs(5));
    let states = sink.states.lock().unwrap();
    assert!(matches!(states.first(), Some((ConnState::Connecting, _))));
    assert!(states.iter().any(|(st, _)| *st == ConnState::Ready));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn interactive_rebase_runs_its_editors_through_the_app_exe() {
    let dir = temp_repo("rebase");
    commit(&dir, "a.txt", "1\n", "base");
    commit(&dir, "b.txt", "2\n", "second");
    commit(&dir, "c.txt", "3\n", "third");

    let s = connect(Arc::new(Sink::default()));
    rpc(
        &s,
        Request::OpenRepo {
            path: dir.to_string_lossy().into_owned(),
        },
    );
    let plan = match rpc(
        &s,
        Request::RebasePlan {
            onto: "HEAD~2".into(),
            keep_merges: false,
        },
    ) {
        Response::RebasePlan { commits, .. } => commits,
        other => panic!("{other:?}"),
    };
    assert_eq!(plan.len(), 2);
    // git calls `<app exe> __rebase-todo|__rebase-editor …`: reorder, and reword the new top
    let steps = vec![
        RebaseStep {
            sha: plan[1].sha.clone(),
            action: RebaseAction::Pick,
            message: None,
        },
        RebaseStep {
            sha: plan[0].sha.clone(),
            action: RebaseAction::Reword,
            message: Some("second, reworded".into()),
        },
    ];
    rpc(
        &s,
        Request::RebaseInteractive {
            onto: "HEAD~2".into(),
            steps,
            keep_merges: false,
        },
    );
    assert_eq!(
        git(&dir, &["log", "--format=%s", "-3"]),
        "second, reworded\nthird\nbase"
    );
    s.disconnect_blocking(Duration::from_secs(5));
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn cancelling_a_local_attempt_and_a_missing_server_exe_fail_clearly() {
    // an exe that does not exist: a message, not a hang
    let mut opts = ConnectOptions::new(LOCAL_TARGET);
    opts.local_exe = Some(PathBuf::from("this-exe-does-not-exist-ratatosk"));
    let err = session::connect(opts, Arc::new(Sink::default()))
        .err()
        .expect("must fail");
    assert!(!err.is_empty());
    assert!(
        !err.contains("ssh"),
        "no ssh wording for a local failure: {err}"
    );

    // a cancelled attempt never starts anything
    let attempt = Arc::new(session::Attempt::default());
    attempt.cancel();
    let mut opts = ConnectOptions::new(LOCAL_TARGET);
    opts.attempt = Some(attempt);
    assert!(session::connect(opts, Arc::new(Sink::default())).is_err());
}
