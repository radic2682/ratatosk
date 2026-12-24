// Operations that must not lose or mix up someone's work.

fn file(r: &Path, name: &str) -> String {
    std::fs::read_to_string(r.join(name)).unwrap()
}

/// Indexes of the lines of `h` given as "+text" or "-text".
fn picked(h: &Hunk, lines: &[&str]) -> Vec<u32> {
    let sign = |l: &DiffLine| match l.kind {
        LineKind::Add => format!("+{}", l.text),
        LineKind::Remove => format!("-{}", l.text),
        _ => String::new(),
    };
    let found: Vec<u32> = (0..h.lines.len())
        .filter(|&i| lines.contains(&sign(&h.lines[i]).as_str()))
        .map(|i| i as u32)
        .collect();
    assert_eq!(found.len(), lines.len());
    found
}

/// The index entry of `f`, with its final newline.
fn staged_text(env: &Env, r: &Path) -> String {
    let out = env.git(r, &["show", ":f"]);
    let size: usize = env.git(r, &["cat-file", "-s", ":f"]).parse().unwrap();
    if size > out.len() {
        out + "\n"
    } else {
        out
    }
}

#[test]
fn picked_lines_keep_their_place_when_staged_unstaged_and_discarded() {
    let env = Env::new();
    let mut c = env.serve(&[]);
    // old, new, picked, staged from old, unstaged or discarded from new
    let cases: [(&str, &str, &[&str], &str, &str); 6] = [
        ("a\nb\n", "A\nB\n", &["-a", "+A"], "A\nb\n", "a\nB\n"),
        ("a\nb\n", "A\nB\n", &["-b", "+B"], "a\nB\n", "A\nb\n"),
        ("a", "a\nb\n", &["+b"], "a\nb\n", "a\n"),
        ("x\na", "x\na\nb", &["+b"], "x\na\nb", "x\na\n"),
        ("a\nb\n", "a", &["-b"], "a\n", "a\nb\n"),
        ("a\nb\n", "A\nB", &["-a", "+A"], "A\nb\n", "a\nB"),
    ];
    for (n, (old, new, lines, staged, back)) in cases.into_iter().enumerate() {
        let r = repo_with(&env, &format!("pick{n}"), &[("f", old)]);
        c.open(&r);
        env.write(&r.join("f"), new);
        let h = c.diff(DiffTarget::Unstaged, "f").hunks.remove(0);
        let sel = picked(&h, lines);
        let stage = |lines: Vec<u32>, reverse: bool, h: &Hunk| Request::StageLines {
            path: "f".into(),
            hunk: 0,
            lines,
            reverse,
            hunk_id: Some(h.id.clone()),
        };
        c.done(stage(sel.clone(), false, &h));
        assert_eq!(staged_text(&env, &r), staged, "stage {lines:?} of {new:?}");
        env.git(&r, &["add", "f"]);
        let s = c.diff(DiffTarget::Staged, "f").hunks.remove(0);
        c.done(stage(picked(&s, lines), true, &s));
        assert_eq!(staged_text(&env, &r), back, "unstage {lines:?} of {new:?}");
        assert_eq!(file(&r, "f"), new, "the work tree is not touched");
        env.git(&r, &["reset", "-q"]);
        c.done(Request::DiscardHunk {
            path: "f".into(),
            hunk: 0,
            lines: Some(sel),
            hunk_id: Some(h.id.clone()),
        });
        assert_eq!(file(&r, "f"), back, "discard {lines:?} of {new:?}");
    }
}

#[test]
fn part_of_a_new_or_deleted_file() {
    let env = Env::new();
    let r = repo_with(&env, "parts", &[("f", "1\n2\n3\n"), ("k", "k\n")]);
    let mut c = env.serve(&[]);
    c.open(&r);
    let lines = |path: &str, line: &str, reverse: bool, h: &Hunk| Request::StageLines {
        path: path.into(),
        hunk: 0,
        lines: picked(h, &[line]),
        reverse,
        hunk_id: Some(h.id.clone()),
    };
    env.write(&r.join("new"), "1\n2\n3\n");
    env.git(&r, &["add", "new"]);
    let h = c.diff(DiffTarget::Staged, "new").hunks.remove(0);
    c.done(lines("new", "+2", true, &h));
    assert_eq!(env.git(&r, &["show", ":new"]), "1\n3");

    std::fs::remove_file(r.join("f")).unwrap();
    let h = c.diff(DiffTarget::Unstaged, "f").hunks.remove(0);
    c.done(Request::DiscardHunk {
        path: "f".into(),
        hunk: 0,
        lines: Some(picked(&h, &["-2"])),
        hunk_id: Some(h.id.clone()),
    });
    assert_eq!(file(&r, "f"), "2\n");
    std::fs::remove_file(r.join("f")).unwrap();
    let h = c.diff(DiffTarget::Unstaged, "f").hunks.remove(0);
    c.done(lines("f", "-2", false, &h));
    assert_eq!(env.git(&r, &["show", ":f"]), "1\n3");
    env.git(&r, &["rm", "-q", "--cached", "f"]);
    let h = c.diff(DiffTarget::Staged, "f").hunks.remove(0);
    c.done(lines("f", "-3", true, &h));
    assert_eq!(env.git(&r, &["show", ":f"]), "3");
}

fn commit_request(message: &str) -> Request {
    Request::Commit {
        message: message.into(),
        amend: false,
        sign_off: false,
        no_verify: false,
        sign: None,
    }
}

/// main and `other` both change f.txt; main is checked out.
fn diverged(env: &Env, name: &str) -> PathBuf {
    let r = repo_with(env, name, &[("f.txt", "base\n")]);
    env.git(&r, &["checkout", "-q", "-b", "other"]);
    commit_file(env, &r, "f.txt", "theirs\n", "theirs");
    env.git(&r, &["checkout", "-q", "main"]);
    commit_file(env, &r, "f.txt", "ours\n", "ours");
    r
}

#[test]
fn undo_forgets_an_operation_aborted_in_a_terminal() {
    let env = Env::new();
    let mut c = env.serve(&[]);
    for op in ["merge", "cherry-pick", "revert", "rebase"] {
        let r = diverged(&env, op);
        c.open(&r);
        let other = env.git(&r, &["rev-parse", "other"]);
        let req = match op {
            "merge" => Request::Merge {
                branch: "other".into(),
                mode: Default::default(),
            },
            "cherry-pick" => Request::CherryPick { sha: other },
            "revert" => Request::Revert { sha: other },
            _ => Request::Rebase {
                onto: "other".into(),
            },
        };
        assert_eq!(c.call(req).unwrap_err().code, ErrorCode::Conflict, "{op}");
        env.git(&r, &[op, "--abort"]);
        commit_file(&env, &r, "terminal.txt", "t\n", "terminal work");
        let terminal = head(&env, &r);
        env.write(&r.join("app.txt"), "app\n");
        c.done(Request::Stage {
            paths: vec!["app.txt".into()],
        });
        c.done(commit_request("app work"));
        let entry = undo_info(&mut c).0.unwrap();
        assert_eq!(entry.kind, UndoKind::Commit, "{op}");
        undo_top(&mut c).unwrap();
        assert_eq!(
            head(&env, &r),
            terminal,
            "{op}: only the app's commit is undone"
        );
    }

    // aborted, and another merge started in the terminal: not the app's either
    let r = diverged(&env, "again");
    c.open(&r);
    let merge = Request::Merge {
        branch: "other".into(),
        mode: Default::default(),
    };
    assert_eq!(c.call(merge).unwrap_err().code, ErrorCode::Conflict);
    env.git(&r, &["merge", "--abort"]);
    commit_file(&env, &r, "terminal.txt", "t\n", "terminal work");
    let terminal = head(&env, &r);
    env.git(&r, &["merge", "-q", "--no-commit", "-s", "ours", "other"]);
    c.done(commit_request("merged"));
    undo_top(&mut c).unwrap();
    assert_eq!(head(&env, &r), terminal);
}

#[test]
fn undo_of_a_commit_that_concluded_a_pull_takes_back_the_merge() {
    let env = Env::new();
    let src = diverged(&env, "pull src");
    let r = env.base.join("pull clone");
    env.git(
        &env.base,
        &["clone", "-q", "-b", "main", "pull src", "pull clone"],
    );
    commit_file(&env, &src, "f.txt", "upstream\n", "upstream");
    commit_file(&env, &r, "f.txt", "local\n", "local");
    let local = head(&env, &r);
    let mut c = env.serve(&[]);
    c.open(&r);
    let pull = Request::Pull {
        mode: PullMode::Merge,
    };
    assert_eq!(c.call(pull).unwrap_err().code, ErrorCode::Conflict);
    c.done(Request::ResolveConflict {
        path: "f.txt".into(),
        side: ConflictSide::Theirs,
    });
    c.done(commit_request("Merge upstream"));
    let merged = head(&env, &r);
    let entry = undo_info(&mut c).0.unwrap();
    assert_eq!(
        (entry.kind, entry.detail.as_deref()),
        (UndoKind::Merge, Some("Merge upstream"))
    );
    undo_top(&mut c).unwrap();
    assert_eq!(head(&env, &r), local);
    let s = c.status();
    assert!(
        s.staged.is_empty() && s.unstaged.is_empty(),
        "nothing left that a commit would flatten"
    );
    redo_top(&mut c).unwrap();
    assert_eq!(head(&env, &r), merged);
}

#[test]
fn undo_of_a_branch_in_use_by_another_worktree_is_refused() {
    let env = Env::new();
    let r = repo_with(&env, "wt main", &[("a.txt", "a\n")]);
    let mut c = env.serve(&[]);
    c.open(&r);
    c.done(Request::CreateBranch {
        name: "x".into(),
        start: None,
        checkout: false,
    });
    env.git(&r, &["worktree", "add", "-q", "../wt x", "x"]);
    let entry = undo_info(&mut c).0.unwrap();
    assert!(entry.blocked.is_some_and(|b| b.contains("checked out in")));
    assert_eq!(undo_top(&mut c).unwrap_err().code, ErrorCode::Conflict);
    assert_eq!(
        env.git(&r, &["branch", "--list", "--format=%(refname:short)", "x"]),
        "x"
    );
    env.git(&r, &["worktree", "remove", "../wt x"]);
    undo_top(&mut c).unwrap();
    assert_eq!(env.git(&r, &["branch", "--list", "x"]), "");
}

#[test]
fn undo_of_a_flow_finish_that_stopped_on_conflicts() {
    let env = Env::new();
    // conflicts with main, with develop, or with both
    for (n, (on_main, on_develop, in_app)) in [
        (true, false, true),
        (false, true, true),
        (true, true, true),
        (true, true, false),
    ]
    .into_iter()
    .enumerate()
    {
        let r = repo_with(
            &env,
            &format!("flow stop {n}"),
            &[("m.txt", "0\n"), ("d.txt", "0\n")],
        );
        let mut c = env.serve(&[]);
        c.open(&r);
        c.done(Request::FlowInit {
            main: "main".into(),
            develop: "develop".into(),
            prefixes: FlowPrefixes::default(),
        });
        c.done(Request::FlowStart {
            kind: FlowKind::Release,
            name: "1.0".into(),
            base: None,
        });
        commit_file(&env, &r, "m.txt", "release\n", "release m");
        commit_file(&env, &r, "d.txt", "release\n", "release d");
        let release = head(&env, &r);
        for (yes, branch, name) in [(on_main, "main", "m.txt"), (on_develop, "develop", "d.txt")] {
            if yes {
                env.git(&r, &["checkout", "-q", branch]);
                commit_file(&env, &r, name, "moved on\n", "moved on");
            }
        }
        env.git(&r, &["checkout", "-q", "release/1.0"]);
        let refs = |env: &Env| env.git(&r, &["for-each-ref", "--format=%(refname) %(objectname)"]);
        let before = refs(&env);
        let finish = || Request::FlowFinish {
            kind: FlowKind::Release,
            name: "1.0".into(),
            tag_message: Some("# 1.0\n\n#12 fixed".into()),
            delete_branch: true,
        };
        for (_, _, name) in [(on_main, "main", "m.txt"), (on_develop, "develop", "d.txt")]
            .into_iter()
            .filter(|x| x.0)
        {
            assert_eq!(c.call(finish()).unwrap_err().code, ErrorCode::Conflict);
            if in_app {
                c.done(Request::ResolveConflict {
                    path: name.into(),
                    side: ConflictSide::Theirs,
                });
                c.done(commit_request("merge release"));
                assert_eq!(undo_info(&mut c).0.unwrap().kind, UndoKind::Merge);
            } else {
                env.git(&r, &["checkout", "--theirs", name]);
                env.git(&r, &["commit", "-q", "-a", "--no-edit"]);
                // the server restarts in between: progress is on disk
                c = env.serve(&[]);
                c.open(&r);
            }
        }
        c.done(finish());
        let after = refs(&env);
        assert_eq!(
            env.git(&r, &["tag", "-l", "--format=%(contents)", "1.0"]),
            "# 1.0\n\n#12 fixed"
        );
        let entry = undo_info(&mut c).0.unwrap();
        assert_eq!((entry.kind, entry.blocked), (UndoKind::FlowFinish, None));
        undo_top(&mut c).unwrap();
        assert_eq!(refs(&env), before, "case {n}");
        assert_eq!(head(&env, &r), release);
        assert_eq!(undo_info(&mut c).0.unwrap().kind, UndoKind::FlowStart);
        redo_top(&mut c).unwrap();
        assert_eq!(refs(&env), after, "case {n}");
    }

    // a commit made on main in between is not thrown away
    let r = repo_with(&env, "flow extra", &[("m.txt", "0\n")]);
    let mut c = env.serve(&[]);
    c.open(&r);
    c.done(Request::FlowInit {
        main: "main".into(),
        develop: "develop".into(),
        prefixes: FlowPrefixes::default(),
    });
    c.done(Request::FlowStart {
        kind: FlowKind::Release,
        name: "1.0".into(),
        base: None,
    });
    commit_file(&env, &r, "m.txt", "release\n", "release");
    env.git(&r, &["checkout", "-q", "main"]);
    commit_file(&env, &r, "m.txt", "moved on\n", "moved on");
    let finish = || Request::FlowFinish {
        kind: FlowKind::Release,
        name: "1.0".into(),
        tag_message: None,
        delete_branch: false,
    };
    assert_eq!(c.call(finish()).unwrap_err().code, ErrorCode::Conflict);
    env.git(&r, &["checkout", "--theirs", "m.txt"]);
    env.git(&r, &["commit", "-q", "-a", "--no-edit"]);
    commit_file(&env, &r, "extra.txt", "x\n", "extra");
    c.done(finish());
    let blocked = undo_info(&mut c).0.unwrap().blocked.unwrap();
    assert!(blocked.contains("main moved"), "{blocked}");
}

#[test]
fn stash_of_a_staged_rename_can_be_popped() {
    let env = Env::new();
    let r = repo_with(
        &env,
        "stash rename",
        &[
            ("old.txt", &numbered(9)),
            ("k.txt", "k\n"),
            ("gone.txt", "g\n"),
        ],
    );
    let mut c = env.serve(&[]);
    c.open(&r);
    env.git(&r, &["mv", "old.txt", "new.txt"]);
    env.git(&r, &["rm", "-q", "gone.txt"]);
    env.write(&r.join("k.txt"), "kept\n");
    let save = |paths: &[&str]| Request::StashSave {
        message: None,
        include_untracked: false,
        paths: Some(paths.iter().map(|p| p.to_string()).collect()),
    };
    // a stash that fails leaves the staged rename as it was
    let before = env.git(&r, &["status", "--porcelain"]);
    assert!(c.call(save(&["new.txt", "nothing.txt"])).is_err());
    assert_eq!(env.git(&r, &["status", "--porcelain"]), before);

    c.done(save(&["new.txt", "gone.txt"]));
    assert_eq!(env.git(&r, &["status", "--porcelain"]), "M k.txt");
    assert_eq!(file(&r, "old.txt"), numbered(9));
    c.done(Request::StashPop {
        index: 0,
        sha: None,
    });
    assert_eq!(file(&r, "new.txt"), numbered(9));
    assert!(!r.join("old.txt").exists() && !r.join("gone.txt").exists());
    assert_eq!(file(&r, "k.txt"), "kept\n");
}

#[test]
fn hundreds_of_paths_at_once() {
    let env = Env::new();
    let r = repo_with(&env, "many", &[("a.txt", "a\n"), ("t.txt", "t\n")]);
    let mut c = env.serve(&[]);
    c.open(&r);
    let mut paths: Vec<String> = (0..700)
        .map(|i| {
            format!(
                "src/components/generated/module {}/한글_{i}_component.tsx",
                i % 20
            )
        })
        .collect();
    for p in &paths {
        env.write(&r.join(p), "x\n");
    }
    env.write(&r.join("t.txt"), "changed\n");
    paths.push("t.txt".into());
    assert!(paths.iter().map(String::len).sum::<usize>() > 34_000);
    c.done(Request::Stage {
        paths: paths.clone(),
    });
    let s = c.status();
    assert_eq!((s.staged.len(), s.unstaged.len()), (701, 0));
    c.done(Request::Unstage {
        paths: paths.clone(),
    });
    let s = c.status();
    assert_eq!((s.staged.len(), s.unstaged.len()), (0, 701));
    let save = |paths: &[String]| Request::StashSave {
        message: None,
        include_untracked: true,
        paths: Some(paths.to_vec()),
    };
    if cfg!(windows) {
        // git itself cannot do this there: refused before anything changes
        let e = c.call(save(&paths[..690])).unwrap_err();
        assert_eq!(e.code, ErrorCode::BadRequest, "{}", e.message);
        assert_eq!(env.git(&r, &["stash", "list"]), "");
        assert_eq!(c.status().unstaged.len(), 701);
    }
    c.done(save(&paths));
    assert!(c.status().unstaged.is_empty());
    c.done(Request::StashPop {
        index: 0,
        sha: None,
    });
    assert_eq!(c.status().unstaged.len(), 701);
    c.done(Request::Discard { paths });
    let s = c.status();
    assert!(s.staged.is_empty() && s.unstaged.is_empty());
    assert_eq!(file(&r, "t.txt"), "t\n");
}

#[test]
fn unstage_an_edited_file_before_the_first_commit() {
    let env = Env::new();
    let r = env.base.join("unborn");
    std::fs::create_dir_all(&r).unwrap();
    env.git(&r, &["init", "-q"]);
    env.write(&r.join("a.txt"), "a\n");
    let mut c = env.serve(&[]);
    c.open(&r);
    c.done(Request::Stage {
        paths: vec!["a.txt".into()],
    });
    env.write(&r.join("a.txt"), "a\nb\n");
    c.done(Request::Unstage {
        paths: vec!["a.txt".into()],
    });
    let s = c.status();
    assert!(s.staged.is_empty());
    assert_eq!(
        kinds(&s.unstaged),
        vec![("a.txt".into(), ChangeKind::Untracked)]
    );
    assert_eq!(file(&r, "a.txt"), "a\nb\n");
}

#[test]
fn discard_of_an_intent_to_add_file_removes_it() {
    let env = Env::new();
    let r = repo_with(&env, "ita", &[("a.txt", "a\n")]);
    let mut c = env.serve(&[]);
    c.open(&r);
    env.write(&r.join("n.txt"), "new\n");
    env.write(&r.join("empty.txt"), "");
    env.write(&r.join("dir/m.txt"), "m\n");
    env.git(&r, &["add", "-N", "n.txt", "dir/m.txt"]);
    env.git(&r, &["add", "empty.txt"]);
    env.write(&r.join("a.txt"), "changed\n");
    env.write(&r.join("empty.txt"), "no longer\n");
    c.done(Request::Discard {
        paths: ["n.txt", "a.txt", "empty.txt", "dir"]
            .map(String::from)
            .to_vec(),
    });
    assert!(!r.join("n.txt").exists() && !r.join("dir").exists());
    assert_eq!(file(&r, "a.txt"), "a\n");
    assert_eq!(
        file(&r, "empty.txt"),
        "",
        "a staged empty file is not a new one"
    );
    assert_eq!(env.git(&r, &["status", "--porcelain"]), "A  empty.txt");

    // as its only hunk
    env.write(&r.join("n.txt"), "new\n");
    env.git(&r, &["add", "-N", "n.txt"]);
    let h = c.diff(DiffTarget::Unstaged, "n.txt").hunks.remove(0);
    c.done(Request::DiscardHunk {
        path: "n.txt".into(),
        hunk: 0,
        lines: None,
        hunk_id: Some(h.id),
    });
    assert!(!r.join("n.txt").exists());
    assert_eq!(env.git(&r, &["status", "--porcelain"]), "A  empty.txt");
}

#[test]
fn merge_and_tag_messages() {
    let env = Env::new();
    let r = diverged(&env, "messages");
    let mut c = env.serve(&[]);
    c.open(&r);
    let merge = Request::Merge {
        branch: "other".into(),
        mode: Default::default(),
    };
    assert_eq!(c.call(merge).unwrap_err().code, ErrorCode::Conflict);
    c.done(Request::ResolveConflict {
        path: "f.txt".into(),
        side: ConflictSide::Ours,
    });
    c.done(Request::Operation {
        action: OperationAction::Continue,
    });
    let message = env.git(&r, &["log", "-1", "--format=%B"]);
    assert!(
        message.starts_with("Merge branch 'other'") && message.lines().count() == 1,
        "{message}"
    );
    c.done(Request::CreateTag {
        name: "v1".into(),
        target: "HEAD".into(),
        message: Some("# Release 1\n\n#12 fixed\nplain".into()),
    });
    assert_eq!(
        env.git(&r, &["tag", "-l", "--format=%(contents)", "v1"]),
        "# Release 1\n\n#12 fixed\nplain"
    );
}

#[test]
fn boundary_commit_of_a_shallow_clone_opens() {
    let env = Env::new();
    let src = repo_with(&env, "deep", &[("a.txt", "a\n")]);
    commit_file(&env, &src, "b.txt", "b\n", "second");
    let url = format!(
        "file:///{}",
        src.to_string_lossy()
            .replace('\\', "/")
            .trim_start_matches('/')
    );
    env.git(
        &env.base,
        &["clone", "-q", "--depth", "1", &url, "shallow2"],
    );
    let r = env.base.join("shallow2");
    let mut c = env.serve(&[]);
    c.open(&r);
    let sha = head(&env, &r);
    let detail = detail_of(&mut c, &sha);
    assert_eq!(detail.message, "second");
    assert!(detail.parents.is_empty());
    let names: Vec<&str> = detail.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(names, ["a.txt", "b.txt"]);
    assert_eq!(c.diff(DiffTarget::Commit { sha }, "a.txt").hunks.len(), 1);
}

#[test]
fn a_background_fetch_asks_nothing() {
    let env = Env::new();
    let r = repo_with(&env, "quiet", &[("a.txt", "a\n")]);
    env.git(&r, &["remote", "add", "origin", "ssh://host.invalid/r.git"]);
    // stands in for ssh: notes how it was started, then fails
    let log = env
        .base
        .join("ssh.log")
        .to_string_lossy()
        .replace('\\', "/");
    env.write(
        &env.base.join("bin/ssh"),
        &format!("#!/bin/sh\necho \"$SSH_ASKPASS|$GCM_INTERACTIVE|$*\" >>'{log}'\nexit 1\n"),
    );
    #[cfg(unix)]
    std::fs::set_permissions(
        env.base.join("bin/ssh"),
        std::os::unix::fs::PermissionsExt::from_mode(0o755),
    )
    .unwrap();
    let ssh = env
        .base
        .join("bin/ssh")
        .to_string_lossy()
        .replace('\\', "/");
    let ssh = format!("'{ssh}' -v");
    let mut c = env.serve(&[("GIT_SSH_COMMAND", &ssh), ("SSH_ASKPASS", "ask-the-user")]);
    c.open(&r);
    let mut started = |background: bool| {
        let _ = std::fs::remove_file(&log);
        c.call(Request::Fetch {
            remote: Some("origin".into()),
            prune: false,
            refspecs: vec![],
            background,
        })
        .unwrap_err();
        std::fs::read_to_string(&log).unwrap()
    };
    let quiet = started(true);
    assert!(quiet.contains("none|never|-v -o BatchMode=yes "), "{quiet}");
    let asked = started(false);
    assert!(asked.starts_with("ask-the-user|"), "{asked}");
    assert!(!asked.contains("BatchMode"), "{asked}");
}
