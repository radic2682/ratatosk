// Guided bisect.

/// `c1`..`c10` on main; the bug arrives in `c7`. Returns the shas, oldest first.
fn bisect_repo(env: &Env) -> (PathBuf, Vec<String>) {
    let r = env.base.join("bisect");
    std::fs::create_dir_all(&r).unwrap();
    env.git(&r, &["init", "-q"]);
    let mut shas = Vec::new();
    for i in 1..=10 {
        let state = if i >= 7 { "bug" } else { "fine" };
        env.write(&r.join("app.txt"), &format!("{state}\nv{i}\n"));
        env.git(&r, &["add", "."]);
        env.git(&r, &["commit", "-q", "-m", &format!("c{i}")]);
        shas.push(env.git(&r, &["rev-parse", "HEAD"]));
    }
    (r, shas)
}

fn bisect_of(cl: &mut Client) -> BisectState {
    *cl.status().bisect.expect("bisecting")
}

fn mark_as(mark: BisectMarkKind) -> Request {
    Request::BisectMark { mark, sha: None }
}

/// Marks HEAD from the file until git names the first bad commit.
fn bisect_to_end(cl: &mut Client, r: &Path) -> BisectState {
    for _ in 0..8 {
        let s = bisect_of(cl);
        if s.first_bad.is_some() {
            return s;
        }
        let bad = file(r, "app.txt").starts_with("bug");
        cl.done(mark_as(if bad {
            BisectMarkKind::Bad
        } else {
            BisectMarkKind::Good
        }));
    }
    panic!("bisect did not finish");
}

#[test]
fn bisect_finds_the_first_bad_commit_and_reset_returns() {
    let env = Env::new();
    let (r, shas) = bisect_repo(&env);
    let mut cl = env.serve(&[]);
    cl.open(&r);
    assert!(cl.status().bisect.is_none());

    cl.done(Request::BisectStart {
        bad: Some("main".into()),
        good: vec![shas[1].clone()],
    });
    let st = cl.status();
    assert_eq!(st.operation.as_deref(), Some("bisect"));
    let s = *st.bisect.unwrap();
    assert_eq!(s.bad.as_deref(), Some(shas[9].as_str()));
    assert_eq!(s.good, vec![shas[1].clone()]);
    assert_eq!(s.original.as_deref(), Some("main"));
    assert_eq!(s.current.as_deref(), Some(env.git(&r, &["rev-parse", "HEAD"]).as_str()));
    // eight candidates (c3..c10): git's own "N left (roughly M steps)"
    assert_eq!((s.remaining, s.steps), (Some(3), Some(2)));
    let mut left = s.candidates.unwrap();
    left.sort();
    let mut want = shas[2..].to_vec();
    want.sort();
    assert_eq!(left, want);

    let end = bisect_to_end(&mut cl, &r);
    assert_eq!(end.first_bad.as_deref(), Some(shas[6].as_str()));
    assert_eq!(end.remaining, None);

    cl.done(Request::BisectReset);
    assert!(cl.status().bisect.is_none());
    assert_eq!(env.git(&r, &["symbolic-ref", "--short", "HEAD"]), "main");
    let err = cl.call(Request::BisectReset).unwrap_err();
    assert_eq!(err.code, ErrorCode::BadRequest);
}

#[test]
fn bisect_one_side_first_and_wrong_order_is_refused() {
    let env = Env::new();
    let (r, shas) = bisect_repo(&env);
    let mut cl = env.serve(&[]);
    cl.open(&r);

    cl.done(Request::BisectStart {
        bad: None,
        good: vec![shas[2].clone()],
    });
    let s = bisect_of(&mut cl);
    assert!(s.bad.is_none());
    assert_eq!(s.good.len(), 1);
    assert_eq!(s.steps, None);
    // a "bad" commit older than the good one would wedge git: refused first
    let err = cl
        .call(Request::BisectMark {
            mark: BisectMarkKind::Bad,
            sha: Some(shas[0].clone()),
        })
        .unwrap_err();
    assert!(err.message.contains("older than the bad commit"), "{err}");
    assert!(bisect_of(&mut cl).bad.is_none());

    cl.done(mark_as(BisectMarkKind::Bad));
    assert!(bisect_of(&mut cl).steps.is_some());
    assert_eq!(bisect_to_end(&mut cl, &r).first_bad.as_deref(), Some(shas[6].as_str()));
    cl.done(Request::BisectReset);

    let err = cl
        .call(Request::BisectStart {
            bad: Some(shas[1].clone()),
            good: vec![shas[4].clone()],
        })
        .unwrap_err();
    assert!(err.message.contains("older than the bad commit"), "{err}");
    assert!(cl.status().bisect.is_none());
}

#[test]
fn bisect_blocked_checkout_is_named_and_can_be_retried() {
    let env = Env::new();
    let (r, shas) = bisect_repo(&env);
    // c3 and c4 have a file the later commits do not
    env.git(&r, &["checkout", "-q", "--detach", &shas[1]]);
    env.write(&r.join("in the way.txt"), "tracked\n");
    env.git(&r, &["add", "."]);
    env.git(&r, &["commit", "-q", "-m", "with file"]);
    env.write(&r.join("app.txt"), "fine\nnext\n");
    env.git(&r, &["commit", "-q", "-am", "after"]);
    env.git(&r, &["rm", "-q", "in the way.txt"]);
    env.git(&r, &["commit", "-q", "-m", "gone"]);
    env.git(&r, &["checkout", "-q", "-B", "work"]);
    let mut cl = env.serve(&[]);
    cl.open(&r);
    env.write(&r.join("in the way.txt"), "mine\n");
    cl.done(Request::BisectStart {
        bad: Some("work".into()),
        good: vec![],
    });
    let before = env.git(&r, &["rev-parse", "HEAD"]);
    let err = cl
        .call(Request::BisectMark {
            mark: BisectMarkKind::Good,
            sha: Some(shas[1].clone()),
        })
        .unwrap_err();
    assert!(
        err.message.contains("would be overwritten by checkout") && err.message.contains("\tin the way.txt"),
        "{err}"
    );
    // the mark is recorded, HEAD did not move
    assert_eq!(bisect_of(&mut cl).good, vec![shas[1].clone()]);
    assert_eq!(env.git(&r, &["rev-parse", "HEAD"]), before);
    assert!(cl.call(Request::BisectNext).is_err());
    std::fs::remove_file(r.join("in the way.txt")).unwrap();
    cl.done(Request::BisectNext);
    // one of the two commits that track the file
    let at = env.git(&r, &["rev-parse", "HEAD"]);
    assert!(at != before && env.git(&r, &["ls-tree", "--name-only", &at]).contains("in the way"));
}

#[test]
fn bisect_skip_can_leave_suspects() {
    let env = Env::new();
    let (r, shas) = bisect_repo(&env);
    let mut cl = env.serve(&[]);
    cl.open(&r);
    cl.done(Request::BisectStart {
        bad: Some(shas[9].clone()),
        good: vec![shas[5].clone()],
    });
    // c7..c10 are candidates: skip every commit that is not the bad one
    for _ in 0..4 {
        if !bisect_of(&mut cl).suspects.is_empty() {
            break;
        }
        cl.done(mark_as(BisectMarkKind::Skip));
    }
    let s = bisect_of(&mut cl);
    assert!(!s.skipped.is_empty());
    assert!(s.suspects.contains(&shas[6]), "{:?}", s.suspects);
    assert_eq!(s.first_bad, None);
}

#[test]
fn bisect_refuses_a_dirty_tree_and_a_running_operation() {
    let env = Env::new();
    let (r, shas) = bisect_repo(&env);
    let mut cl = env.serve(&[]);
    cl.open(&r);
    let start = || Request::BisectStart {
        bad: Some(shas[9].clone()),
        good: vec![shas[1].clone()],
    };

    env.write(&r.join("app.txt"), "local edit\n");
    let err = cl.call(start()).unwrap_err();
    assert!(err.message.contains("uncommitted changes"), "{err}");
    assert!(cl.status().bisect.is_none());
    assert_eq!(file(&r, "app.txt"), "local edit\n");
    env.git(&r, &["checkout", "-q", "--", "app.txt"]);

    // untracked files are no reason to refuse
    env.write(&r.join("notes.txt"), "n\n");
    cl.done(start());
    let err = cl.call(start()).unwrap_err();
    assert_eq!(err.code, ErrorCode::Conflict);
    assert!(err.message.contains("bisect"), "{err}");
    // the older abort path still ends it
    cl.done(Request::Operation {
        action: OperationAction::Abort,
    });
    assert!(cl.status().bisect.is_none());

    env.git(&r, &["checkout", "-q", "-b", "other", &shas[3]]);
    env.write(&r.join("app.txt"), "other\n");
    env.git(&r, &["commit", "-q", "-am", "other"]);
    let out = Command::new("git")
        .current_dir(&r)
        .args(["-c", "user.name=t", "-c", "user.email=t@example.com", "merge", "main"])
        .output()
        .unwrap();
    assert!(!out.status.success(), "expected a conflict");
    let err = cl.call(start()).unwrap_err();
    assert_eq!(err.code, ErrorCode::Conflict);
    assert!(err.message.contains("merge"), "{err}");
}
