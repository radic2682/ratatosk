// ───────────────────────── interactive rebase, undo / redo ─────────────────────────
// (included into e2e.rs so the harness there is shared)

/// `base` (tagged `base`) plus one commit per entry of `commits`:
/// (subject, file, content).
fn linear_repo(env: &Env, name: &str, commits: &[(&str, &str, &str)]) -> PathBuf {
    let r = repo_with(env, name, &[("base.txt", "base\n")]);
    env.git(&r, &["tag", "base"]);
    for (subject, file, content) in commits {
        env.write(&r.join(file), content);
        env.git(&r, &["add", "-A"]);
        env.git(&r, &["commit", "-q", "-m", subject]);
    }
    r
}

fn four(env: &Env, name: &str) -> PathBuf {
    linear_repo(
        env,
        name,
        &[
            ("c1", "f1.txt", "1\n"),
            ("c2", "f2.txt", "2\n"),
            ("c3", "f3.txt", "3\n"),
            ("c4", "f4.txt", "4\n"),
        ],
    )
}

fn plan(c: &mut Client, onto: &str) -> Vec<PlanCommit> {
    match c.ok(Request::RebasePlan {
        onto: onto.into(),
        keep_merges: false,
    }) {
        Response::RebasePlan { commits, .. } => commits,
        other => panic!("{other:?}"),
    }
}

fn sha_of(plan: &[PlanCommit], summary: &str) -> String {
    plan.iter()
        .find(|p| p.summary == summary)
        .unwrap_or_else(|| panic!("{summary} not in plan"))
        .sha
        .clone()
}

fn st(sha: &str, action: RebaseAction, message: Option<&str>) -> RebaseStep {
    RebaseStep {
        sha: sha.into(),
        action,
        message: message.map(str::to_string),
    }
}

/// Full messages from HEAD down to (not including) `base`, newest first.
fn messages_since_base(env: &Env, r: &Path) -> Vec<String> {
    let out = env.git(r, &["log", "--format=%B%x01", "base..HEAD"]);
    out.split('\x01')
        .map(|m| m.trim().to_string())
        .filter(|m| !m.is_empty())
        .collect()
}

fn undo_info(c: &mut Client) -> (Option<UndoEntry>, Option<UndoEntry>) {
    match c.ok(Request::UndoInfo) {
        Response::Undo { undo, redo } => (undo, redo),
        other => panic!("{other:?}"),
    }
}

fn undo_top(c: &mut Client) -> Result<Response, RpcError> {
    let (u, _) = undo_info(c);
    c.call(Request::Undo {
        id: u.expect("something to undo").id,
    })
}

fn redo_top(c: &mut Client) -> Result<Response, RpcError> {
    let (_, r) = undo_info(c);
    c.call(Request::Redo {
        id: r.expect("something to redo").id,
    })
}

fn rebase_i(c: &mut Client, steps: Vec<RebaseStep>) -> Result<Response, RpcError> {
    c.call(Request::RebaseInteractive {
        onto: "base".into(),
        steps,
        keep_merges: false,
    })
}

#[test]
fn rebase_plan_lists_oldest_first_and_refuses_odd_shapes() {
    let env = Env::new();
    let r = four(&env, "plan");
    let mut c = env.serve(&[]);
    c.open(&r);
    let p = plan(&mut c, "base");
    let names: Vec<&str> = p.iter().map(|p| p.summary.as_str()).collect();
    assert_eq!(names, ["c1", "c2", "c3", "c4"]);
    assert_eq!(p[0].author, "Test Author");
    assert_eq!(p[0].sha.len(), 40);
    assert!(p[0].sha.starts_with(&p[0].short));
    match c.ok(Request::RebasePlan {
        onto: "base".into(),
        keep_merges: false,
    }) {
        Response::RebasePlan {
            branch,
            head_sha,
            onto_sha,
            ..
        } => {
            assert_eq!(branch, "main");
            assert_eq!(head_sha, env.git(&r, &["rev-parse", "HEAD"]));
            assert_eq!(onto_sha, env.git(&r, &["rev-parse", "base"]));
        }
        other => panic!("{other:?}"),
    }
    let err = c
        .call(Request::RebasePlan {
            onto: "nope".into(),
            keep_merges: false,
        })
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::NotFound);
    assert!(c
        .call(Request::RebasePlan {
            onto: "--exec=x".into(),
            keep_merges: false,
        })
        .is_err());

    // merges in range are refused (no --rebase-merges)
    env.git(&r, &["checkout", "-q", "-b", "side", "base"]);
    env.write(&r.join("side.txt"), "s\n");
    env.git(&r, &["add", "."]);
    env.git(&r, &["commit", "-q", "-m", "side"]);
    env.git(&r, &["checkout", "-q", "main"]);
    env.git(&r, &["merge", "-q", "--no-ff", "--no-edit", "side"]);
    let err = c
        .call(Request::RebasePlan {
            onto: "base".into(),
            keep_merges: false,
        })
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::BadRequest);
    assert!(err.message.contains("merge"), "{}", err.message);
    assert!(rebase_i(&mut c, vec![]).is_err());

    // detached HEAD is refused
    env.git(&r, &["checkout", "-q", "--detach", "HEAD"]);
    let err = c
        .call(Request::RebasePlan {
            onto: "base".into(),
            keep_merges: false,
        })
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::BadRequest);
    assert!(err.message.contains("detached"), "{}", err.message);
}

#[test]
fn rebase_interactive_reorders_squashes_fixes_rewords_and_drops() {
    let env = Env::new();
    // quotes, spaces and non-ASCII in the path: the editor commands quote it
    let r = four(&env, "it's a répo $(x)");
    let mut c = env.serve(&[]);
    c.open(&r);

    // reorder
    let p = plan(&mut c, "base");
    let (c1, c2, c3, c4) = (
        sha_of(&p, "c1"),
        sha_of(&p, "c2"),
        sha_of(&p, "c3"),
        sha_of(&p, "c4"),
    );
    rebase_i(
        &mut c,
        vec![
            st(&c3, RebaseAction::Pick, None),
            st(&c1, RebaseAction::Pick, None),
            st(&c4, RebaseAction::Pick, None),
            st(&c2, RebaseAction::Pick, None),
        ],
    )
    .unwrap();
    assert_eq!(messages_since_base(&env, &r), ["c2", "c4", "c1", "c3"]);
    assert!(!r.join(".git/ratatosk-rebase").exists());
    // journaled
    let (u, _) = undo_info(&mut c);
    assert_eq!(u.unwrap().kind, UndoKind::InteractiveRebase);

    // squash with a message, fixup, reword, drop in one go
    let p = plan(&mut c, "base");
    let (c1, c2, c3, c4) = (
        sha_of(&p, "c1"),
        sha_of(&p, "c2"),
        sha_of(&p, "c3"),
        sha_of(&p, "c4"),
    );
    let squash_msg = "Combined \"one\" and 'two'\n\n#42 stays: lines with # are kept\nünïcødé ✓ $(touch pwned) `id`";
    let reword_msg = "Reworded: it's \"quoted\"\n\nbody line\n# not a comment";
    rebase_i(
        &mut c,
        vec![
            st(&c1, RebaseAction::Pick, None),
            st(&c2, RebaseAction::Squash, Some(squash_msg)),
            st(&c3, RebaseAction::Reword, Some(reword_msg)),
            st(&c4, RebaseAction::Fixup, None),
        ],
    )
    .unwrap();
    assert_eq!(messages_since_base(&env, &r), [reword_msg, squash_msg]);
    for f in ["f1.txt", "f2.txt", "f3.txt", "f4.txt"] {
        assert!(r.join(f).exists(), "{f}");
    }
    assert!(!r.join("pwned").exists());

    // squash without a message: git's combined default, comments stripped
    let p = plan(&mut c, "base");
    let a = p[0].sha.clone();
    let b = p[1].sha.clone();
    rebase_i(
        &mut c,
        vec![
            st(&a, RebaseAction::Pick, None),
            st(&b, RebaseAction::Squash, None),
        ],
    )
    .unwrap();
    let msgs = messages_since_base(&env, &r);
    assert_eq!(msgs.len(), 1);
    assert!(msgs[0].starts_with("Combined \"one\""), "{}", msgs[0]);
    assert!(msgs[0].contains("Reworded: it's"), "{}", msgs[0]);
    // like git's own default, every line starting with # goes
    assert!(!msgs[0].contains("# not a comment"), "{}", msgs[0]);
    assert!(!msgs[0].contains("This is a combination"), "{}", msgs[0]);

    // drop
    let p = plan(&mut c, "base");
    rebase_i(&mut c, vec![st(&p[0].sha, RebaseAction::Drop, None)]).unwrap();
    assert!(messages_since_base(&env, &r).is_empty());
    assert!(!r.join("f1.txt").exists());

    // undo the drop: back to the single squashed commit
    undo_top(&mut c).unwrap();
    assert_eq!(messages_since_base(&env, &r).len(), 1);
    assert!(r.join("f1.txt").exists());
}

#[test]
fn rebase_interactive_validates_steps() {
    let env = Env::new();
    let r = four(&env, "validate");
    let mut c = env.serve(&[]);
    c.open(&r);
    let p = plan(&mut c, "base");
    let all = |actions: [RebaseAction; 4]| -> Vec<RebaseStep> {
        p.iter()
            .zip(actions)
            .map(|(pc, a)| st(&pc.sha, a, None))
            .collect()
    };
    use RebaseAction::*;
    let head = env.git(&r, &["rev-parse", "HEAD"]);
    let code = |c: &mut Client, steps| rebase_i(c, steps).unwrap_err().code;
    assert_eq!(code(&mut c, all([Fixup, Pick, Pick, Pick])), ErrorCode::BadRequest);
    assert_eq!(code(&mut c, all([Drop, Squash, Pick, Pick])), ErrorCode::BadRequest);
    assert_eq!(code(&mut c, all([Pick, Reword, Pick, Pick])), ErrorCode::BadRequest);
    // a commit missing from the steps: the plan moved on
    let mut short = all([Pick, Pick, Pick, Pick]);
    short.pop();
    assert_eq!(code(&mut c, short), ErrorCode::Conflict);
    let mut dup = all([Pick, Pick, Pick, Pick]);
    dup[3] = dup[0].clone();
    assert_eq!(code(&mut c, dup), ErrorCode::BadRequest);
    let mut msg_on_pick = all([Pick, Pick, Pick, Pick]);
    msg_on_pick[1].message = Some("x".into());
    assert_eq!(code(&mut c, msg_on_pick), ErrorCode::BadRequest);
    assert_eq!(env.git(&r, &["rev-parse", "HEAD"]), head);
    assert!(!r.join(".git/ratatosk-rebase").exists());
}

/// base: f.txt = "1"; c1: f = "2"; c2: f = "3"; c3: g.txt. Dropping c1
/// makes c2 conflict.
fn conflicting(env: &Env, name: &str) -> PathBuf {
    let r = linear_repo(
        env,
        name,
        &[
            ("seed", "f.txt", "1\n"),
            ("c1", "f.txt", "2\n"),
            ("c2", "f.txt", "3\n"),
            ("c3", "g.txt", "g\n"),
        ],
    );
    env.git(&r, &["tag", "-f", "base", "HEAD~3"]);
    r
}

#[test]
fn rebase_interactive_conflict_continue_keeps_messages_and_abort_cleans_up() {
    let env = Env::new();
    let r = conflicting(&env, "conflict");
    let original = env.git(&r, &["rev-parse", "HEAD"]);
    let mut c = env.serve(&[]);
    c.open(&r);
    let p = plan(&mut c, "base");
    let names: Vec<&str> = p.iter().map(|p| p.summary.as_str()).collect();
    assert_eq!(names, ["c1", "c2", "c3"]);
    let steps = vec![
        st(&p[0].sha, RebaseAction::Drop, None),
        st(&p[1].sha, RebaseAction::Pick, None),
        st(&p[2].sha, RebaseAction::Reword, Some("c3 reworded ✓\n\n# kept")),
    ];

    // abort: back where we started, state gone
    let err = rebase_i(&mut c, steps.clone()).unwrap_err();
    assert_eq!(err.code, ErrorCode::Conflict, "{}", err.message);
    assert_eq!(c.status().operation.as_deref(), Some("rebase"));
    assert!(r.join(".git/ratatosk-rebase/state.json").exists());
    // undo is refused while the rebase is in progress
    let (u, _) = undo_info(&mut c);
    assert!(u.is_none() || u.unwrap().blocked.is_some());
    c.done(Request::Operation {
        action: OperationAction::Abort,
    });
    assert_eq!(env.git(&r, &["rev-parse", "HEAD"]), original);
    assert!(!r.join(".git/ratatosk-rebase").exists());
    assert!(c.status().operation.is_none());
    assert!(undo_info(&mut c).0.is_none(), "an aborted rebase is not journaled");

    // continue: the reword after the conflict still gets its message
    let err = rebase_i(&mut c, steps).unwrap_err();
    assert_eq!(err.code, ErrorCode::Conflict);
    env.write(&r.join("f.txt"), "3\n");
    c.done(Request::Stage {
        paths: vec!["f.txt".into()],
    });
    c.done(Request::Operation {
        action: OperationAction::Continue,
    });
    assert!(c.status().operation.is_none());
    assert!(!r.join(".git/ratatosk-rebase").exists());
    let msgs = messages_since_base(&env, &r);
    assert_eq!(msgs, ["c3 reworded ✓\n\n# kept", "c2"]);
    // the finished rebase is journaled and undoable
    let (u, _) = undo_info(&mut c);
    let u = u.unwrap();
    assert_eq!(u.kind, UndoKind::InteractiveRebase);
    assert!(u.blocked.is_none(), "{:?}", u.blocked);
    undo_top(&mut c).unwrap();
    assert_eq!(env.git(&r, &["rev-parse", "HEAD"]), original);
    redo_top(&mut c).unwrap();
    assert_eq!(messages_since_base(&env, &r)[0], "c3 reworded ✓\n\n# kept");
}

#[test]
fn rebase_interactive_refuses_while_busy() {
    let env = Env::new();
    let r = conflicting(&env, "busy");
    let mut c = env.serve(&[]);
    c.open(&r);
    let p = plan(&mut c, "base");
    let steps: Vec<RebaseStep> = vec![
        st(&p[0].sha, RebaseAction::Drop, None),
        st(&p[1].sha, RebaseAction::Pick, None),
        st(&p[2].sha, RebaseAction::Pick, None),
    ];
    assert_eq!(
        rebase_i(&mut c, steps.clone()).unwrap_err().code,
        ErrorCode::Conflict
    );
    let err = rebase_i(&mut c, steps).unwrap_err();
    assert_eq!(err.code, ErrorCode::BadRequest);
    // skip works through our wrapper and finishes the rebase
    c.done(Request::Operation {
        action: OperationAction::Skip,
    });
    assert!(c.status().operation.is_none());
    assert!(!r.join(".git/ratatosk-rebase").exists());
    assert_eq!(messages_since_base(&env, &r), ["c3"]);
}

// ───────────────────────── undo / redo ─────────────────────────

fn head(env: &Env, r: &Path) -> String {
    env.git(r, &["rev-parse", "HEAD"])
}

fn branch(env: &Env, r: &Path) -> String {
    env.git(r, &["symbolic-ref", "--short", "-q", "HEAD"])
}

#[test]
fn undo_commit_and_amend_keep_changes_staged() {
    let env = Env::new();
    let r = repo_with(&env, "undo commit", &[("a.txt", "a\n")]);
    let mut c = env.serve(&[]);
    c.open(&r);
    assert_eq!(undo_info(&mut c), (None, None));
    let base = head(&env, &r);

    env.write(&r.join("a.txt"), "a\nb\n");
    c.done(Request::Stage {
        paths: vec!["a.txt".into()],
    });
    c.done(Request::Commit {
        message: "second".into(),
        amend: false,
        sign_off: false,
        no_verify: false,
        sign: None,
    });
    let second = head(&env, &r);
    let (u, rd) = undo_info(&mut c);
    let u = u.unwrap();
    assert_eq!(u.kind, UndoKind::Commit);
    assert_eq!(u.detail.as_deref(), Some("second"));
    assert!(u.blocked.is_none());
    assert!(rd.is_none());

    // a wrong id is refused
    let err = c.call(Request::Undo { id: u.id + 100 }).unwrap_err();
    assert_eq!(err.code, ErrorCode::Conflict);

    c.done(Request::Undo { id: u.id });
    assert_eq!(head(&env, &r), base);
    let s = c.status();
    assert_eq!(kinds(&s.staged), [("a.txt".to_string(), ChangeKind::Modified)]);
    let (u2, rd) = undo_info(&mut c);
    assert!(u2.is_none());
    assert_eq!(rd.unwrap().id, u.id);
    redo_top(&mut c).unwrap();
    assert_eq!(head(&env, &r), second);
    assert!(c.status().staged.is_empty());

    // amend: undo restores the commit as it was
    c.done(Request::Commit {
        message: "second, amended".into(),
        amend: true,
        sign_off: false,
        no_verify: false,
        sign: None,
    });
    assert_ne!(head(&env, &r), second);
    let (u, _) = undo_info(&mut c);
    assert_eq!(u.as_ref().unwrap().kind, UndoKind::Amend);
    undo_top(&mut c).unwrap();
    assert_eq!(head(&env, &r), second);

    // a new operation clears the redo stack
    env.write(&r.join("a.txt"), "a\nb\nc\n");
    c.done(Request::Stage {
        paths: vec!["a.txt".into()],
    });
    c.done(Request::Commit {
        message: "third".into(),
        amend: false,
        sign_off: false,
        no_verify: false,
        sign: None,
    });
    assert!(undo_info(&mut c).1.is_none());

    // a commit made in a terminal invalidates the entry
    env.write(&r.join("t.txt"), "t\n");
    env.git(&r, &["add", "."]);
    env.git(&r, &["commit", "-q", "-m", "terminal"]);
    let (u, _) = undo_info(&mut c);
    let u = u.unwrap();
    assert!(u.blocked.as_deref().unwrap().contains("HEAD moved"), "{:?}", u.blocked);
    let err = c.call(Request::Undo { id: u.id }).unwrap_err();
    assert_eq!(err.code, ErrorCode::Conflict);
    assert!(err.message.contains("HEAD moved"), "{}", err.message);
    // once the terminal commit is gone again, undo works
    env.git(&r, &["reset", "-q", "--hard", "HEAD~1"]);
    c.done(Request::Undo { id: u.id });

    // discard is not journaled
    let before = undo_info(&mut c);
    env.write(&r.join("a.txt"), "changed\n");
    c.done(Request::Discard {
        paths: vec!["a.txt".into()],
    });
    assert_eq!(undo_info(&mut c), before);
}

#[test]
fn undo_survives_reconnect_and_root_commit() {
    let env = Env::new();
    let r = env.base.join("fresh");
    std::fs::create_dir_all(&r).unwrap();
    env.git(&r, &["init", "-q"]);
    env.write(&r.join("a.txt"), "a\n");
    {
        let mut c = env.serve(&[]);
        c.open(&r);
        c.done(Request::Stage {
            paths: vec!["a.txt".into()],
        });
        c.done(Request::Commit {
            message: "root".into(),
            amend: false,
            sign_off: false,
            no_verify: false,
            sign: None,
        });
    }
    let mut c = env.serve(&[]);
    c.open(&r);
    let (u, _) = undo_info(&mut c);
    assert_eq!(u.unwrap().detail.as_deref(), Some("root"));
    undo_top(&mut c).unwrap();
    // back to an unborn branch with the file staged
    assert_eq!(branch(&env, &r), "main");
    let mut cmd = Command::new("git");
    env.git_env(&mut cmd);
    assert!(!cmd
        .current_dir(&r)
        .args(["rev-parse", "-q", "--verify", "HEAD"])
        .status()
        .unwrap()
        .success());
    assert_eq!(
        kinds(&c.status().staged),
        [("a.txt".to_string(), ChangeKind::Added)]
    );
    redo_top(&mut c).unwrap();
    assert_eq!(env.git(&r, &["log", "--format=%s"]), "root");
}

#[test]
fn undo_branch_operations() {
    let env = Env::new();
    let r = sample_repo(&env);
    env.git(&r, &["remote", "add", "origin", "https://example.com/r.git"]);
    let f2 = env.git(&r, &["rev-parse", "feature"]);
    env.git(&r, &["update-ref", "refs/remotes/origin/topic", &f2]);
    let mut c = env.serve(&[]);
    c.open(&r);
    let main = head(&env, &r);

    // checkout and back
    c.done(Request::Checkout {
        branch: "feature".into(),
    });
    assert_eq!(undo_info(&mut c).0.unwrap().kind, UndoKind::Checkout);
    undo_top(&mut c).unwrap();
    assert_eq!(branch(&env, &r), "main");
    redo_top(&mut c).unwrap();
    assert_eq!(branch(&env, &r), "feature");
    undo_top(&mut c).unwrap();

    // checking out a remote branch creates a tracking branch; undo removes it
    c.done(Request::Checkout {
        branch: "origin/topic".into(),
    });
    assert_eq!(branch(&env, &r), "topic");
    undo_top(&mut c).unwrap();
    assert_eq!(branch(&env, &r), "main");
    assert!(!c.refs().local.iter().any(|b| b.name == "topic"));
    redo_top(&mut c).unwrap();
    assert_eq!(branch(&env, &r), "topic");
    assert_eq!(env.git(&r, &["config", "branch.topic.remote"]), "origin");
    undo_top(&mut c).unwrap();

    // create + checkout
    c.done(Request::CreateBranch {
        name: "new".into(),
        start: None,
        checkout: true,
    });
    assert_eq!(branch(&env, &r), "new");
    undo_top(&mut c).unwrap();
    assert_eq!(branch(&env, &r), "main");
    assert!(!c.refs().local.iter().any(|b| b.name == "new"));
    redo_top(&mut c).unwrap();
    assert_eq!(branch(&env, &r), "new");
    undo_top(&mut c).unwrap();

    // create without checkout; moved elsewhere → refused
    c.done(Request::CreateBranch {
        name: "side".into(),
        start: Some("v1".into()),
        checkout: false,
    });
    env.git(&r, &["branch", "-f", "side", "main"]);
    let (u, _) = undo_info(&mut c);
    let u = u.unwrap();
    assert!(u.blocked.as_deref().unwrap().contains("moved"), "{:?}", u.blocked);
    assert_eq!(
        c.call(Request::Undo { id: u.id }).unwrap_err().code,
        ErrorCode::Conflict
    );
    env.git(&r, &["branch", "-f", "side", "v1"]);
    c.done(Request::Undo { id: u.id });
    assert!(!c.refs().local.iter().any(|b| b.name == "side"));

    // delete restores the branch and its upstream setting
    env.git(&r, &["config", "branch.feature.remote", "origin"]);
    env.git(&r, &["config", "branch.feature.merge", "refs/heads/feature"]);
    c.done(Request::DeleteBranch {
        name: "feature".into(),
        force: true,
    });
    assert_eq!(undo_info(&mut c).0.unwrap().kind, UndoKind::DeleteBranch);
    undo_top(&mut c).unwrap();
    assert_eq!(env.git(&r, &["rev-parse", "feature"]), f2);
    assert_eq!(env.git(&r, &["config", "branch.feature.remote"]), "origin");
    assert_eq!(
        env.git(&r, &["config", "branch.feature.merge"]),
        "refs/heads/feature"
    );
    redo_top(&mut c).unwrap();
    assert!(!c.refs().local.iter().any(|b| b.name == "feature"));
    undo_top(&mut c).unwrap();

    // rename (the current branch, so HEAD follows)
    c.done(Request::RenameBranch {
        from: "main".into(),
        to: "trunk".into(),
    });
    assert_eq!(branch(&env, &r), "trunk");
    undo_top(&mut c).unwrap();
    assert_eq!(branch(&env, &r), "main");
    assert_eq!(head(&env, &r), main);
    redo_top(&mut c).unwrap();
    assert_eq!(branch(&env, &r), "trunk");
    undo_top(&mut c).unwrap();
}

#[test]
fn undo_history_moves_need_a_clean_tree() {
    let env = Env::new();
    let r = sample_repo(&env);
    let mut c = env.serve(&[]);
    c.open(&r);
    let main = head(&env, &r);

    // hard reset
    c.done(Request::Reset {
        target: "HEAD~1".into(),
        mode: ResetMode::Hard,
    });
    assert_ne!(head(&env, &r), main);
    env.write(&r.join("a.txt"), "dirty\n");
    let err = undo_top(&mut c).unwrap_err();
    assert_eq!(err.code, ErrorCode::Conflict);
    assert!(err.message.contains("changes"), "{}", err.message);
    env.git(&r, &["checkout", "-q", "--", "a.txt"]);
    // untracked files do not count
    env.write(&r.join("untracked.txt"), "u\n");
    undo_top(&mut c).unwrap();
    assert_eq!(head(&env, &r), main);
    std::fs::remove_file(r.join("untracked.txt")).unwrap();

    // mixed reset
    c.done(Request::Reset {
        target: "HEAD~1".into(),
        mode: ResetMode::Mixed,
    });
    undo_top(&mut c).unwrap();
    assert_eq!(head(&env, &r), main);
    assert!(c.status().unstaged.is_empty());

    // merge (fast-forward from c2's line), cherry-pick, revert
    env.git(&r, &["checkout", "-q", "-b", "work", "v1"]);
    let work = head(&env, &r);
    c.done(Request::Merge {
        branch: "feature".into(),
        mode: Default::default(),
    });
    assert_ne!(head(&env, &r), work);
    assert_eq!(undo_info(&mut c).0.unwrap().kind, UndoKind::Merge);
    undo_top(&mut c).unwrap();
    assert_eq!(head(&env, &r), work);
    redo_top(&mut c).unwrap();
    let merged = head(&env, &r);

    let c3 = env.git(&r, &["rev-parse", "main~1"]);
    c.done(Request::CherryPick { sha: c3 });
    assert_eq!(undo_info(&mut c).0.unwrap().kind, UndoKind::CherryPick);
    let picked = head(&env, &r);
    c.done(Request::Revert {
        sha: picked.clone(),
    });
    assert_eq!(undo_info(&mut c).0.unwrap().kind, UndoKind::Revert);
    undo_top(&mut c).unwrap();
    assert_eq!(head(&env, &r), picked);
    undo_top(&mut c).unwrap();
    assert_eq!(head(&env, &r), merged);

    // plain rebase
    env.git(&r, &["checkout", "-q", "-b", "re", "v1"]);
    env.write(&r.join("r.txt"), "r\n");
    env.git(&r, &["add", "."]);
    env.git(&r, &["commit", "-q", "-m", "r"]);
    let re = head(&env, &r);
    c.done(Request::Rebase {
        onto: "feature".into(),
    });
    assert_ne!(head(&env, &r), re);
    assert_eq!(undo_info(&mut c).0.unwrap().kind, UndoKind::Rebase);
    undo_top(&mut c).unwrap();
    assert_eq!(head(&env, &r), re);
    assert_eq!(branch(&env, &r), "re");
}

#[test]
fn undo_merge_finished_after_conflicts() {
    let env = Env::new();
    let r = repo_with(&env, "merge conflict", &[("f.txt", "base\n")]);
    env.git(&r, &["checkout", "-q", "-b", "other"]);
    env.write(&r.join("f.txt"), "theirs\n");
    env.git(&r, &["commit", "-q", "-am", "theirs"]);
    env.git(&r, &["checkout", "-q", "main"]);
    env.write(&r.join("f.txt"), "ours\n");
    env.git(&r, &["commit", "-q", "-am", "ours"]);
    let ours = head(&env, &r);
    let mut c = env.serve(&[]);
    c.open(&r);
    let err = c
        .call(Request::Merge {
            branch: "other".into(),
            mode: Default::default(),
        })
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Conflict);
    c.done(Request::ResolveConflict {
        path: "f.txt".into(),
        side: ConflictSide::Theirs,
    });
    c.done(Request::Operation {
        action: OperationAction::Continue,
    });
    assert_ne!(head(&env, &r), ours);
    let (u, _) = undo_info(&mut c);
    assert_eq!(u.unwrap().kind, UndoKind::Merge);
    undo_top(&mut c).unwrap();
    assert_eq!(head(&env, &r), ours);
    assert_eq!(std::fs::read_to_string(r.join("f.txt")).unwrap(), "ours\n");
}

#[test]
fn undo_stash_drop_and_tags() {
    let env = Env::new();
    let r = repo_with(&env, "stash tags", &[("a.txt", "a\n")]);
    let mut c = env.serve(&[]);
    c.open(&r);

    env.write(&r.join("a.txt"), "stashed\n");
    c.done(Request::StashSave {
        message: Some("my work".into()),
        include_untracked: false,
        paths: None,
    });
    let sha = env.git(&r, &["rev-parse", "stash@{0}"]);
    c.done(Request::StashDrop {
        index: 0,
        sha: Some(sha.clone()),
    });
    let (u, _) = undo_info(&mut c);
    let u = u.unwrap();
    assert_eq!(u.kind, UndoKind::StashDrop);
    assert!(u.detail.unwrap().contains("my work"));
    undo_top(&mut c).unwrap();
    assert_eq!(env.git(&r, &["rev-parse", "stash@{0}"]), sha);
    assert!(env
        .git(&r, &["log", "-g", "--format=%gs", "refs/stash"])
        .contains("my work"));
    redo_top(&mut c).unwrap();
    assert_eq!(env.git(&r, &["stash", "list"]), "");
    undo_top(&mut c).unwrap();

    // annotated tag create / delete
    c.done(Request::CreateTag {
        name: "v9".into(),
        target: "HEAD".into(),
        message: Some("nine".into()),
    });
    let obj = env.git(&r, &["rev-parse", "refs/tags/v9"]);
    undo_top(&mut c).unwrap();
    assert!(!c.refs().tags.iter().any(|t| t.name == "v9"));
    redo_top(&mut c).unwrap();
    assert_eq!(env.git(&r, &["rev-parse", "refs/tags/v9"]), obj);
    c.done(Request::DeleteTag { name: "v9".into() });
    assert_eq!(undo_info(&mut c).0.unwrap().kind, UndoKind::DeleteTag);
    undo_top(&mut c).unwrap();
    assert_eq!(env.git(&r, &["rev-parse", "refs/tags/v9"]), obj);
    assert_eq!(env.git(&r, &["cat-file", "-t", "v9"]), "tag");
    // recreated elsewhere by a terminal: redo (delete) is refused
    env.git(&r, &["tag", "-f", "v9", "HEAD"]);
    let err = redo_top(&mut c).unwrap_err();
    assert_eq!(err.code, ErrorCode::Conflict);
}
