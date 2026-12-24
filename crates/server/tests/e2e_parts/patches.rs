// Merge options and patch export / apply.

/// `main` with c1, c2; `topic` two commits ahead of c1, touching other files.
fn diverged_repo(env: &Env) -> PathBuf {
    let r = env.base.join("merge modes");
    std::fs::create_dir_all(&r).unwrap();
    env.git(&r, &["init", "-q"]);
    env.write(&r.join("a.txt"), "one\n");
    env.git(&r, &["add", "."]);
    env.git(&r, &["commit", "-q", "-m", "c1"]);
    env.git(&r, &["checkout", "-q", "-b", "topic"]);
    env.write(&r.join("t.txt"), "t1\n");
    env.git(&r, &["add", "."]);
    env.git(&r, &["commit", "-q", "-m", "t1"]);
    env.write(&r.join("t.txt"), "t1\nt2\n");
    env.git(&r, &["commit", "-q", "-am", "t2"]);
    env.git(&r, &["checkout", "-q", "main"]);
    env.write(&r.join("m.txt"), "m\n");
    env.git(&r, &["add", "."]);
    env.git(&r, &["commit", "-q", "-m", "c2"]);
    r
}

fn merge_req(branch: &str, mode: MergeMode) -> Request {
    Request::Merge {
        branch: branch.into(),
        mode,
    }
}

fn parents(env: &Env, r: &Path) -> usize {
    env.git(r, &["log", "-1", "--format=%P"])
        .split_whitespace()
        .count()
}

#[test]
fn merge_without_a_mode_is_a_plain_merge() {
    let old: Request = serde_json::from_str(r#"{"type":"merge","branch":"topic"}"#).unwrap();
    assert_eq!(old, merge_req("topic", MergeMode::Default));
}

#[test]
fn merge_modes() {
    let env = Env::new();
    let r = diverged_repo(&env);
    let mut cl = env.serve(&[]);
    cl.open(&r);
    let base = env.git(&r, &["rev-parse", "HEAD"]);

    // ff-only refuses diverged histories and leaves everything alone
    let e = cl.call(merge_req("topic", MergeMode::FfOnly)).unwrap_err();
    assert_eq!(e.code, ErrorCode::GitFailed);
    assert!(e.message.to_lowercase().contains("fast-forward"), "{e}");
    assert_eq!(env.git(&r, &["rev-parse", "HEAD"]), base);

    // squash: staged, nothing committed, the message ready, no undo entry
    cl.done(merge_req("topic", MergeMode::Squash));
    assert_eq!(env.git(&r, &["rev-parse", "HEAD"]), base);
    let st = cl.status();
    assert!(st.squash && st.operation.is_none(), "{st:?}");
    assert_eq!(st.staged.len(), 1);
    let msg = std::fs::read_to_string(r.join(".git/SQUASH_MSG")).unwrap();
    assert!(msg.contains("t1") && msg.contains("t2"), "{msg}");
    match cl.ok(Request::UndoInfo) {
        Response::Undo { undo, .. } => assert!(undo.is_none(), "{undo:?}"),
        other => panic!("{other:?}"),
    }
    // abort takes it back
    cl.done(Request::Operation {
        action: OperationAction::Abort,
    });
    let st = cl.status();
    assert!(!st.squash && st.staged.is_empty(), "{st:?}");
    assert!(!r.join("t.txt").exists());

    // squash again and commit: one parent
    cl.done(merge_req("topic", MergeMode::Squash));
    cl.done(Request::Commit {
        message: "topic as one".into(),
        amend: false,
        sign_off: false,
        no_verify: false,
        sign: None,
    });
    assert_eq!(parents(&env, &r), 1);
    assert!(!cl.status().squash);

    // no-ff makes a merge commit even where a fast-forward would do
    env.git(&r, &["checkout", "-q", "-b", "ahead"]);
    env.write(&r.join("n.txt"), "n\n");
    env.git(&r, &["add", "."]);
    env.git(&r, &["commit", "-q", "-m", "n"]);
    env.git(&r, &["checkout", "-q", "main"]);
    let before = env.git(&r, &["rev-parse", "HEAD"]);
    cl.done(merge_req("ahead", MergeMode::NoFf));
    assert_eq!(parents(&env, &r), 2);
    env.git(&r, &["reset", "-q", "--hard", &before]);
    cl.done(merge_req("ahead", MergeMode::FfOnly));
    assert_eq!(
        env.git(&r, &["rev-parse", "HEAD"]),
        env.git(&r, &["rev-parse", "ahead"])
    );
}

#[test]
fn squash_with_conflicts_can_be_taken_back() {
    let env = Env::new();
    let r = diverged_repo(&env);
    env.write(&r.join("t.txt"), "mine\n");
    env.git(&r, &["add", "."]);
    env.git(&r, &["commit", "-q", "-m", "mine"]);
    let mut cl = env.serve(&[]);
    cl.open(&r);
    let e = cl.call(merge_req("topic", MergeMode::Squash)).unwrap_err();
    assert_eq!(e.code, ErrorCode::Conflict, "{e}");
    let st = cl.status();
    assert!(st.squash && st.operation.is_none(), "{st:?}");
    assert!(st.unstaged.iter().any(|f| f.kind == ChangeKind::Conflicted));
    cl.done(Request::Operation {
        action: OperationAction::Abort,
    });
    let st = cl.status();
    assert!(!st.squash && st.unstaged.is_empty() && st.staged.is_empty());
}

fn export(cl: &mut Client, shas: &[&str], base: Option<&str>) -> (String, String, u32) {
    match cl.ok(Request::FormatPatch {
        shas: shas.iter().map(|s| s.to_string()).collect(),
        base: base.map(str::to_string),
    }) {
        Response::Patch {
            name,
            data,
            commits,
        } => (name, data, commits),
        other => panic!("{other:?}"),
    }
}

fn apply_req(data: &str, mode: PatchMode) -> Request {
    Request::ApplyPatch {
        data: data.into(),
        mode,
    }
}

/// Standard base64, for hand-made patches.
fn b64(data: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for c in data.chunks(3) {
        let n = c
            .iter()
            .enumerate()
            .fold(0u32, |a, (i, &b)| a | (b as u32) << (16 - 8 * i));
        for i in 0..4 {
            if i <= c.len() {
                out.push(T[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

#[test]
fn patch_export_and_am_round_trip() {
    let env = Env::new();
    let r = diverged_repo(&env);
    let mut cl = env.serve(&[]);
    cl.open(&r);
    let t2 = env.git(&r, &["rev-parse", "topic"]);
    let t1 = env.git(&r, &["rev-parse", "topic~1"]);
    let base = env.git(&r, &["rev-parse", "HEAD"]);

    let (name, one, n) = export(&mut cl, &[&t1], None);
    assert_eq!((name.as_str(), n), ("0001-t1.patch", 1));
    assert!(!one.is_empty());
    let (_, two, n) = export(&mut cl, &[&t1, &t2], None);
    assert_eq!(n, 2);
    let (name, range, n) = export(&mut cl, &["topic"], Some("main"));
    assert_eq!(n, 2);
    assert!(name.starts_with("2-patches-"), "{name}");
    assert!(!range.is_empty() && !two.is_empty());
    // diff.noprefix must not produce a patch git cannot read back
    env.git(&r, &["config", "diff.noprefix", "true"]);

    cl.done(apply_req(&two, PatchMode::Am));
    assert_eq!(env.git(&r, &["log", "--format=%s", "-3"]), "t2\nt1\nc2");
    assert_eq!(std::fs::read_to_string(r.join("t.txt")).unwrap(), "t1\nt2\n");
    // one undo entry for all the commits
    let undo = match cl.ok(Request::UndoInfo) {
        Response::Undo { undo: Some(u), .. } => u,
        other => panic!("{other:?}"),
    };
    assert_eq!(undo.kind, UndoKind::ApplyPatch);
    cl.done(Request::Undo { id: undo.id });
    assert_eq!(env.git(&r, &["rev-parse", "HEAD"]), base);

    // only the files
    cl.done(apply_req(&range, PatchMode::Apply));
    assert_eq!(env.git(&r, &["rev-parse", "HEAD"]), base);
    let st = cl.status();
    assert!(st.staged.is_empty() && !st.unstaged.is_empty(), "{st:?}");
    // applying again does not fit any more, and says where
    let e = cl.call(apply_req(&range, PatchMode::Apply)).unwrap_err();
    assert_eq!(e.code, ErrorCode::GitFailed);
    assert!(e.message.contains("t.txt"), "{e}");

    // merge commits have no patch
    env.git(&r, &["checkout", "-q", "--", "."]);
    env.git(&r, &["clean", "-qfd"]);
    env.git(&r, &["merge", "-q", "--no-edit", "topic"]);
    let head = env.git(&r, &["rev-parse", "HEAD"]);
    let e = cl
        .call(Request::FormatPatch {
            shas: vec![head],
            base: None,
        })
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::BadRequest, "{e}");
    // neither do empty commits (newer git writes a mail without a diff for them)
    env.git(&r, &["commit", "-q", "--allow-empty", "-m", "empty"]);
    let head = env.git(&r, &["rev-parse", "HEAD"]);
    let e = cl
        .call(Request::FormatPatch {
            shas: vec![head],
            base: None,
        })
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::BadRequest, "{e}");
}

#[test]
fn am_refusals_leave_no_state() {
    let env = Env::new();
    let r = diverged_repo(&env);
    let mut cl = env.serve(&[]);
    cl.open(&r);
    let bare = b"diff --git a/m.txt b/m.txt\n--- a/m.txt\n+++ b/m.txt\n@@ -1 +1 @@\n-m\n+M\n";
    let e = cl.call(apply_req(&b64(bare), PatchMode::Am)).unwrap_err();
    assert_eq!(e.code, ErrorCode::BadRequest, "{e}");
    assert!(cl.status().operation.is_none());
    cl.done(apply_req(&b64(bare), PatchMode::Apply));
    env.git(&r, &["add", "."]);
    let (_, patch, _) = export(&mut cl, &["topic~1"], None);
    let e = cl.call(apply_req(&patch, PatchMode::Am)).unwrap_err();
    assert!(e.message.contains("staged"), "{e}");
    assert!(cl.status().operation.is_none());
    let e = cl.call(apply_req("", PatchMode::Am)).unwrap_err();
    assert_eq!(e.code, ErrorCode::BadRequest);
    let big = "A".repeat(MAX_PATCH / 3 * 4 + MAX_PATCH / 16 + 4);
    let e = cl.call(apply_req(&big, PatchMode::Apply)).unwrap_err();
    assert!(e.message.contains("20 MB"), "{e}");
}

#[test]
fn am_conflict_abort_then_continue_and_undo() {
    let env = Env::new();
    let r = diverged_repo(&env);
    let mut cl = env.serve(&[]);
    cl.open(&r);
    let (_, patch, _) = export(&mut cl, &["topic~1", "topic"], None);
    env.write(&r.join("t.txt"), "mine\n");
    env.git(&r, &["add", "."]);
    env.git(&r, &["commit", "-q", "-m", "mine"]);
    let base = env.git(&r, &["rev-parse", "HEAD"]);

    let e = cl.call(apply_req(&patch, PatchMode::Am)).unwrap_err();
    assert_eq!(e.code, ErrorCode::Conflict, "{e}");
    assert_eq!(cl.status().operation.as_deref(), Some("am"));
    // a second patch waits for the first
    let e = cl.call(apply_req(&patch, PatchMode::Am)).unwrap_err();
    assert_eq!(e.code, ErrorCode::BadRequest, "{e}");
    cl.done(Request::Operation {
        action: OperationAction::Abort,
    });
    assert!(cl.status().operation.is_none());
    assert_eq!(env.git(&r, &["rev-parse", "HEAD"]), base);

    cl.call(apply_req(&patch, PatchMode::Am)).unwrap_err();
    env.write(&r.join("t.txt"), "t1\n");
    cl.done(Request::Stage {
        paths: vec!["t.txt".into()],
    });
    // the second patch applies on top of the resolved one
    cl.done(Request::Operation {
        action: OperationAction::Continue,
    });
    assert!(cl.status().operation.is_none());
    assert_eq!(env.git(&r, &["log", "--format=%s", "-3"]), "t2\nt1\nmine");
    let undo = match cl.ok(Request::UndoInfo) {
        Response::Undo { undo: Some(u), .. } => u,
        other => panic!("{other:?}"),
    };
    assert_eq!(undo.kind, UndoKind::ApplyPatch);
    cl.done(Request::Undo { id: undo.id });
    assert_eq!(env.git(&r, &["rev-parse", "HEAD"]), base);
}
