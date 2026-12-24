// ───────────────────────── protocol v1 additions ─────────────────────────
// (included into e2e.rs so the harness there is shared)

fn diff_ws(c: &mut Client, target: DiffTarget, path: &str, ws: bool) -> FileDiff {
    match c.ok(Request::Diff {
        target,
        path: path.into(),
        ignore_whitespace: ws,
    }) {
        Response::Diff { diff } => diff,
        other => panic!("{other:?}"),
    }
}

fn numbered(n: usize) -> String {
    (1..=n).map(|i| format!("line {i}\n")).collect()
}

fn repo_with(env: &Env, name: &str, files: &[(&str, &str)]) -> PathBuf {
    let r = env.base.join(name);
    std::fs::create_dir_all(&r).unwrap();
    env.git(&r, &["init", "-q"]);
    for (p, content) in files {
        env.write(&r.join(p), content);
    }
    env.git(&r, &["add", "."]);
    env.git(&r, &["commit", "-q", "-m", "base"]);
    r
}

#[test]
fn diff_ids_whitespace_range_and_conflicts() {
    let env = Env::new();
    let r = repo_with(&env, "ids", &[("f.txt", &numbered(30))]);
    let mut c = env.serve(&[]);
    c.open(&r);

    // ids: a stale id is refused with Conflict; the current one works
    env.write(
        &r.join("f.txt"),
        &numbered(30).replace("line 3\n", "line three\n"),
    );
    let d = c.diff(DiffTarget::Unstaged, "f.txt");
    assert_eq!(d.hunks.len(), 1);
    assert!(d.hunks[0].complete);
    let old_id = d.hunks[0].id.clone();
    env.write(
        &r.join("f.txt"),
        &numbered(30).replace("line 3\n", "line THREE\n"),
    );
    let err = c
        .call(Request::StageHunk {
            path: "f.txt".into(),
            hunk: 0,
            reverse: false,
            hunk_id: Some(old_id),
        })
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Conflict);
    assert_eq!(err.message, "The diff changed; refresh and try again.");
    let d = c.diff(DiffTarget::Unstaged, "f.txt");
    c.done(Request::StageHunk {
        path: "f.txt".into(),
        hunk: 0,
        reverse: false,
        hunk_id: Some(d.hunks[0].id.clone()),
    });
    assert_eq!(c.status().staged.len(), 1);

    // whitespace: a re-indent disappears with -w; such hunks are not stageable
    c.done(Request::Commit {
        message: "three".into(),
        amend: false,
        sign_off: false,
        no_verify: false,
        sign: None,
    });
    let reindented = numbered(30)
        .replace("line 3\n", "line THREE\n")
        .replace("line 10\n", "    line 10\n");
    env.write(
        &r.join("f.txt"),
        &reindented.replace("line 20\n", "line twenty\n"),
    );
    let plain = c.diff(DiffTarget::Unstaged, "f.txt");
    assert_eq!(plain.hunks.len(), 2);
    let ws = diff_ws(&mut c, DiffTarget::Unstaged, "f.txt", true);
    assert_eq!(ws.hunks.len(), 1, "only the real change is left");
    assert!(ws
        .hunks
        .iter()
        .all(|h| !h.complete && h.id.starts_with("w-")));
    let err = c
        .call(Request::StageHunk {
            path: "f.txt".into(),
            hunk: 0,
            reverse: false,
            hunk_id: Some(ws.hunks[0].id.clone()),
        })
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::BadRequest);

    // range: between two revisions, and from a revision to the work tree
    let head = env.git(&r, &["rev-parse", "HEAD"]);
    let base = env.git(&r, &["rev-parse", "HEAD~1"]);
    let d = c.diff(
        DiffTarget::Range {
            from: base.clone(),
            to: Some(head.clone()),
        },
        "f.txt",
    );
    assert_eq!(d.hunks.len(), 1);
    let d = c.diff(
        DiffTarget::Range {
            from: base.clone(),
            to: None,
        },
        "f.txt",
    );
    // the line 3 and line 10 changes are close enough to share a hunk
    assert_eq!(d.hunks.len(), 2);
    assert_eq!(
        c.call(Request::Diff {
            target: DiffTarget::Range {
                from: "--output=x".into(),
                to: None
            },
            path: "f.txt".into(),
            ignore_whitespace: false
        })
        .unwrap_err()
        .code,
        ErrorCode::BadRequest
    );

    // conflicts: an ordinary two-way diff with the markers, never stageable
    env.git(&r, &["checkout", "-q", "--", "f.txt"]);
    env.git(&r, &["checkout", "-q", "-b", "other", "HEAD~1"]);
    env.write(
        &r.join("f.txt"),
        &numbered(30).replace("line 3\n", "line drei\n"),
    );
    env.git(&r, &["commit", "-q", "-am", "other"]);
    env.git(&r, &["checkout", "-q", "main"]);
    let err = c
        .call(Request::Merge {
            branch: "other".into(),
            mode: Default::default(),
        })
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Conflict);
    let d = c.diff(DiffTarget::Unstaged, "f.txt");
    assert!(!d.hunks.is_empty(), "conflicted file shows its markers");
    assert!(d.hunks.iter().all(|h| !h.complete));
    assert!(d
        .hunks
        .iter()
        .flat_map(|h| &h.lines)
        .any(|l| l.text.starts_with("<<<<<<<")));
    let err = c
        .call(Request::StageHunk {
            path: "f.txt".into(),
            hunk: 0,
            reverse: false,
            hunk_id: None,
        })
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::BadRequest);

    // resolve by taking theirs, then continue the merge without an editor
    c.done(Request::ResolveConflict {
        path: "f.txt".into(),
        side: ConflictSide::Theirs,
    });
    assert!(std::fs::read_to_string(r.join("f.txt"))
        .unwrap()
        .contains("line drei"));
    c.done(Request::Operation {
        action: OperationAction::Continue,
    });
    let s = c.status();
    assert_eq!(s.operation, None);
    assert_eq!(c.log()[0].parents.len(), 2);
    assert_eq!(
        c.call(Request::Operation {
            action: OperationAction::Abort
        })
        .unwrap_err()
        .code,
        ErrorCode::BadRequest
    );
}

#[test]
fn line_staging_and_hunk_discard() {
    let env = Env::new();
    let r = repo_with(&env, "lines", &[("f.txt", &numbered(30))]);
    // user config that changes patch headers must not break staging
    env.git(&r, &["config", "diff.noprefix", "true"]);
    env.git(&r, &["config", "diff.mnemonicPrefix", "true"]);
    let mut c = env.serve(&[]);
    c.open(&r);

    // one hunk: line 2 replaced, a line added after line 3
    env.write(
        &r.join("f.txt"),
        &numbered(30)
            .replace("line 2\n", "line TWO\n")
            .replace("line 3\n", "line 3\nextra\n"),
    );
    let d = c.diff(DiffTarget::Unstaged, "f.txt");
    assert_eq!(d.hunks.len(), 1);
    let h = &d.hunks[0];
    let idx = |text: &str, kind: LineKind| {
        h.lines
            .iter()
            .position(|l| l.text == text && l.kind == kind)
            .unwrap() as u32
    };
    let add_extra = idx("extra", LineKind::Add);

    // stage only "extra"
    c.done(Request::StageLines {
        path: "f.txt".into(),
        hunk: 0,
        lines: vec![add_extra],
        reverse: false,
        hunk_id: Some(h.id.clone()),
    });
    let staged = c.diff(DiffTarget::Staged, "f.txt");
    let staged_lines: Vec<(LineKind, &str)> = staged.hunks[0]
        .lines
        .iter()
        .filter(|l| l.kind != LineKind::Context)
        .map(|l| (l.kind, l.text.as_str()))
        .collect();
    assert_eq!(staged_lines, vec![(LineKind::Add, "extra")]);
    let unstaged = c.diff(DiffTarget::Unstaged, "f.txt");
    assert!(unstaged.hunks[0].lines.iter().any(|l| l.text == "line TWO"));
    assert!(!unstaged.hunks[0]
        .lines
        .iter()
        .any(|l| l.text == "extra" && l.kind == LineKind::Add));

    // unstage it again by line
    let sh = &staged.hunks[0];
    let i = sh
        .lines
        .iter()
        .position(|l| l.text == "extra" && l.kind == LineKind::Add)
        .unwrap() as u32;
    c.done(Request::StageLines {
        path: "f.txt".into(),
        hunk: 0,
        lines: vec![i],
        reverse: true,
        hunk_id: Some(sh.id.clone()),
    });
    assert!(c.diff(DiffTarget::Staged, "f.txt").hunks.is_empty());

    // discard just the "line TWO" change (both of its lines) from the work tree
    let d = c.diff(DiffTarget::Unstaged, "f.txt");
    let h = &d.hunks[0];
    let rm = h
        .lines
        .iter()
        .position(|l| l.text == "line 2" && l.kind == LineKind::Remove)
        .unwrap() as u32;
    let add = h
        .lines
        .iter()
        .position(|l| l.text == "line TWO" && l.kind == LineKind::Add)
        .unwrap() as u32;
    c.done(Request::DiscardHunk {
        path: "f.txt".into(),
        hunk: 0,
        lines: Some(vec![rm, add]),
        hunk_id: Some(h.id.clone()),
    });
    assert_eq!(
        std::fs::read_to_string(r.join("f.txt")).unwrap(),
        numbered(30).replace("line 3\n", "line 3\nextra\n")
    );
    // and then the rest of the hunk
    let d = c.diff(DiffTarget::Unstaged, "f.txt");
    c.done(Request::DiscardHunk {
        path: "f.txt".into(),
        hunk: 0,
        lines: None,
        hunk_id: Some(d.hunks[0].id.clone()),
    });
    assert_eq!(
        std::fs::read_to_string(r.join("f.txt")).unwrap(),
        numbered(30)
    );
    assert!(c.status().unstaged.is_empty());

    // selected lines of an untracked file
    env.write(&r.join("new.txt"), "a\nb\nc\n");
    let d = c.diff(DiffTarget::Unstaged, "new.txt");
    c.done(Request::StageLines {
        path: "new.txt".into(),
        hunk: 0,
        lines: vec![0, 2],
        reverse: false,
        hunk_id: Some(d.hunks[0].id.clone()),
    });
    assert_eq!(env.git(&r, &["show", ":new.txt"]), "a\nc");
    assert_eq!(
        std::fs::read_to_string(r.join("new.txt")).unwrap(),
        "a\nb\nc\n"
    );
    // single lines of an untracked file cannot be discarded
    env.write(&r.join("u.txt"), "x\ny\n");
    assert_eq!(
        c.call(Request::DiscardHunk {
            path: "u.txt".into(),
            hunk: 0,
            lines: Some(vec![0]),
            hunk_id: None
        })
        .unwrap_err()
        .code,
        ErrorCode::BadRequest
    );
    c.done(Request::DiscardHunk {
        path: "u.txt".into(),
        hunk: 0,
        lines: None,
        hunk_id: None,
    });
    assert!(!r.join("u.txt").exists());
}

#[test]
fn rename_unstage_and_mode_changes() {
    let env = Env::new();
    let r = repo_with(
        &env,
        "modes",
        &[("old.txt", &numbered(20)), ("s.sh", "echo hi\n")],
    );
    let mut c = env.serve(&[]);
    c.open(&r);

    env.git(&r, &["mv", "old.txt", "new.txt"]);
    let s = c.status();
    assert_eq!(
        kinds(&s.staged),
        vec![("new.txt".into(), ChangeKind::Renamed)]
    );
    c.done(Request::Unstage {
        paths: vec!["new.txt".into()],
    });
    let s = c.status();
    assert!(
        s.staged.is_empty(),
        "the old path's deletion is unstaged too: {:?}",
        s.staged
    );

    // unstaging one hunk of a staged rename keeps the rename staged
    env.git(&r, &["add", "-A"]);
    env.write(
        &r.join("new.txt"),
        &numbered(20)
            .replace("line 2\n", "line two\n")
            .replace("line 18\n", "line eighteen\n"),
    );
    env.git(&r, &["add", "new.txt"]);
    let staged = c.diff(DiffTarget::Staged, "new.txt");
    assert_eq!(staged.old_path.as_deref(), Some("old.txt"));
    assert_eq!(staged.hunks.len(), 2);
    c.done(Request::StageHunk {
        path: "new.txt".into(),
        hunk: 0,
        reverse: true,
        hunk_id: Some(staged.hunks[0].id.clone()),
    });
    let s = c.status();
    assert_eq!(
        kinds(&s.staged),
        vec![("new.txt".into(), ChangeKind::Renamed)]
    );
    let staged = c.diff(DiffTarget::Staged, "new.txt");
    assert_eq!(staged.hunks.len(), 1);
    assert!(staged.hunks[0]
        .lines
        .iter()
        .any(|l| l.text == "line eighteen"));
    env.git(&r, &["commit", "-q", "-m", "renamed"]);

    // mode changes are left out of hunk staging; a mode-only change says so
    #[cfg(unix)]
    {
        env.git(&r, &["config", "core.fileMode", "true"]);
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(r.join("s.sh"), std::fs::Permissions::from_mode(0o755)).unwrap();
        let err = c
            .call(Request::StageHunk {
                path: "s.sh".into(),
                hunk: 0,
                reverse: false,
                hunk_id: None,
            })
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::BadRequest);
        assert!(err.message.contains("mode"), "{}", err.message);
        env.write(&r.join("s.sh"), "echo hello\n");
        c.done(Request::StageHunk {
            path: "s.sh".into(),
            hunk: 0,
            reverse: false,
            hunk_id: None,
        });
        let summary = env.git(&r, &["diff", "--cached", "--summary"]);
        assert!(!summary.contains("mode change"), "{summary}");
        assert!(env.git(&r, &["diff", "--summary"]).contains("mode change"));
    }
}

#[test]
fn compare_history_blame_blob_template() {
    let env = Env::new();
    let r = repo_with(
        &env,
        "inspect",
        &[
            ("a b.txt", "one\ntwo\n"),
            ("img.bin", "\u{0}\u{1}\u{2}binary"),
        ],
    );
    env.write(&r.join("a b.txt"), "one\ntwo\nthree\n");
    env.git(&r, &["commit", "-q", "-am", "add three"]);
    env.git(&r, &["mv", "a b.txt", "c d.txt"]);
    env.git(&r, &["commit", "-q", "-m", "rename"]);
    env.write(&r.join("c d.txt"), "one\nTWO\nthree\n");
    env.git(&r, &["commit", "-q", "-am", "shout"]);
    let mut c = env.serve(&[]);
    c.open(&r);

    // HEAD~1 is the pure rename
    match c.ok(Request::Compare {
        from: "HEAD~2".into(),
        to: Some("HEAD~1".into()),
    }) {
        Response::Compare { files, truncated } => {
            assert!(!truncated);
            assert_eq!(kinds(&files), vec![("c d.txt".into(), ChangeKind::Renamed)]);
            assert_eq!(files[0].old_path.as_deref(), Some("a b.txt"));
        }
        other => panic!("{other:?}"),
    }
    env.write(&r.join("c d.txt"), "changed in work tree\n");
    match c.ok(Request::Compare {
        from: "HEAD".into(),
        to: None,
    }) {
        Response::Compare { files, .. } => assert_eq!(
            kinds(&files),
            vec![("c d.txt".into(), ChangeKind::Modified)]
        ),
        other => panic!("{other:?}"),
    }

    match c.ok(Request::FileHistory {
        path: "c d.txt".into(),
        limit: 50,
    }) {
        Response::History { entries } => {
            let got: Vec<(&str, &str)> = entries
                .iter()
                .map(|e| (e.summary.as_str(), e.path.as_str()))
                .collect();
            assert_eq!(
                got,
                vec![
                    ("shout", "c d.txt"),
                    ("rename", "c d.txt"),
                    ("add three", "a b.txt"),
                    ("base", "a b.txt")
                ]
            );
            assert!(entries
                .iter()
                .all(|e| e.author == "Test Author" && e.sha.starts_with(&e.short)));
        }
        other => panic!("{other:?}"),
    }

    match c.ok(Request::Blame {
        path: "c d.txt".into(),
        rev: Some("HEAD".into()),
    }) {
        Response::Blame { lines, truncated } => {
            assert!(!truncated);
            let got: Vec<(&str, &str, u32)> = lines
                .iter()
                .map(|l| (l.text.as_str(), l.summary.as_str(), l.line_no))
                .collect();
            assert_eq!(
                got,
                vec![
                    ("one", "base", 1),
                    ("TWO", "shout", 2),
                    ("three", "add three", 3)
                ]
            );
        }
        other => panic!("{other:?}"),
    }
    match c.ok(Request::Blame {
        path: "c d.txt".into(),
        rev: None,
    }) {
        Response::Blame { lines, .. } => {
            assert_eq!(lines.len(), 1);
            assert!(lines[0].sha.chars().all(|ch| ch == '0'), "uncommitted line");
        }
        other => panic!("{other:?}"),
    }

    let blob = |c: &mut Client, rev: Option<&str>, path: &str, max: u32| match c.ok(Request::Blob {
        rev: rev.map(str::to_string),
        path: path.into(),
        max_bytes: max,
        raw: false,
    }) {
        Response::Blob {
            data,
            size,
            truncated,
            ..
        } => (data, size, truncated),
        other => panic!("{other:?}"),
    };
    assert_eq!(
        blob(&mut c, Some("HEAD"), "img.bin", 1000),
        ("AAECYmluYXJ5".into(), 9, false)
    );
    assert_eq!(
        blob(&mut c, Some("HEAD"), "img.bin", 3),
        ("AAEC".into(), 9, true)
    );
    assert_eq!(blob(&mut c, None, "c d.txt", 1000).1, 21);
    env.write(&r.join("c d.txt"), "index version\n");
    env.git(&r, &["add", "c d.txt"]);
    env.write(&r.join("c d.txt"), "work tree version\n");
    let (data, _, _) = blob(&mut c, Some(":"), "c d.txt", 1000);
    assert_eq!(data, "aW5kZXggdmVyc2lvbgo=");
    assert_eq!(
        c.call(Request::Blob {
            rev: None,
            path: "../outside".into(),
            max_bytes: 10,
            raw: false,
        })
        .unwrap_err()
        .code,
        ErrorCode::BadRequest
    );
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink("/etc/hostname", r.join("escape")).unwrap();
        assert_eq!(
            c.call(Request::Blob {
                rev: None,
                path: "escape".into(),
                max_bytes: 10,
                raw: false,
            })
            .unwrap_err()
            .code,
            ErrorCode::BadRequest
        );
    }

    assert_eq!(
        c.ok(Request::CommitTemplate),
        Response::Template { text: None }
    );
    env.write(&r.join("tmpl.txt"), "Summary\n\n# why:\n");
    env.git(&r, &["config", "commit.template", "tmpl.txt"]);
    assert_eq!(
        c.ok(Request::CommitTemplate),
        Response::Template {
            text: Some("Summary\n\n# why:\n".into())
        }
    );
}

#[test]
fn cherry_pick_revert_reset_rebase() {
    let env = Env::new();
    let r = repo_with(&env, "history", &[("a.txt", "a\n"), ("b.txt", "b\n")]);
    env.git(&r, &["checkout", "-q", "-b", "topic"]);
    env.write(&r.join("t.txt"), "t\n");
    env.git(&r, &["add", "."]);
    env.git(&r, &["commit", "-q", "-m", "topic file"]);
    env.write(&r.join("a.txt"), "topic a\n");
    env.git(&r, &["commit", "-q", "-am", "topic edits a"]);
    env.git(&r, &["checkout", "-q", "main"]);
    env.write(&r.join("a.txt"), "main a\n");
    env.git(&r, &["commit", "-q", "-am", "main edits a"]);
    let topic_file = env.git(&r, &["rev-parse", "topic~1"]);
    let topic_a = env.git(&r, &["rev-parse", "topic"]);
    let mut c = env.serve(&[]);
    c.open(&r);

    let id = c.start(Request::CherryPick {
        sha: topic_file.clone(),
    });
    c.wait(id).unwrap();
    assert!(r.join("t.txt").exists());
    assert_eq!(head_summary(&mut c), "topic file");

    let err = c
        .call(Request::CherryPick {
            sha: topic_a.clone(),
        })
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Conflict, "{err:?}");
    assert_eq!(c.status().operation.as_deref(), Some("cherry-pick"));
    c.done(Request::Operation {
        action: OperationAction::Abort,
    });
    assert_eq!(c.status().operation, None);

    c.done(Request::Revert { sha: "HEAD".into() });
    assert!(!r.join("t.txt").exists());
    assert!(head_summary(&mut c).starts_with("Revert"));

    c.done(Request::Reset {
        target: "HEAD~1".into(),
        mode: ResetMode::Soft,
    });
    assert_eq!(
        c.status().staged.len(),
        1,
        "soft reset keeps the revert staged"
    );
    c.done(Request::Reset {
        target: "HEAD".into(),
        mode: ResetMode::Hard,
    });
    assert!(c.status().staged.is_empty() && r.join("t.txt").exists());
    assert_eq!(
        c.call(Request::Reset {
            target: "--hard".into(),
            mode: ResetMode::Mixed
        })
        .unwrap_err()
        .code,
        ErrorCode::BadRequest
    );

    // rebase topic onto main: conflicts on a.txt, resolve with ours, continue
    c.done(Request::Checkout {
        branch: "topic".into(),
    });
    let err = c
        .call(Request::Rebase {
            onto: "main".into(),
        })
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Conflict, "{err:?}");
    assert_eq!(c.status().operation.as_deref(), Some("rebase"));
    c.done(Request::ResolveConflict {
        path: "a.txt".into(),
        side: ConflictSide::Theirs,
    });
    c.done(Request::Operation {
        action: OperationAction::Continue,
    });
    assert_eq!(c.status().operation, None);
    assert_eq!(
        std::fs::read_to_string(r.join("a.txt")).unwrap(),
        "topic a\n"
    );
    let head = head_summary(&mut c);
    assert_eq!(head, "topic edits a");

    // modify/delete conflict: taking the deleting side removes the file
    env.git(&r, &["checkout", "-q", "-b", "del", "main"]);
    env.git(&r, &["rm", "-q", "b.txt"]);
    env.git(&r, &["commit", "-q", "-m", "delete b"]);
    env.git(&r, &["checkout", "-q", "-b", "mod", "main"]);
    env.write(&r.join("b.txt"), "modified b\n");
    env.git(&r, &["commit", "-q", "-am", "modify b"]);
    let err = c
        .call(Request::Merge {
            branch: "del".into(),
            mode: Default::default(),
        })
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Conflict, "{err:?}");
    c.done(Request::ResolveConflict {
        path: "b.txt".into(),
        side: ConflictSide::Theirs,
    });
    assert!(!r.join("b.txt").exists());
    c.done(Request::Operation {
        action: OperationAction::Continue,
    });
    assert_eq!(c.status().operation, None);
    assert_eq!(
        c.call(Request::ResolveConflict {
            path: "a.txt".into(),
            side: ConflictSide::Ours
        })
        .unwrap_err()
        .code,
        ErrorCode::BadRequest
    );
}

#[test]
fn tags_remotes_ignore_commit_options_stash() {
    let env = Env::new();
    let r = sample_repo(&env);
    let remote = env.base.join("remote.git");
    env.git(
        &env.base,
        &["init", "-q", "--bare", remote.to_str().unwrap()],
    );
    let mut c = env.serve(&[]);
    c.open(&r);

    // remotes
    c.done(Request::AddRemote {
        name: "up".into(),
        url: remote.to_string_lossy().into(),
    });
    c.done(Request::RenameRemote {
        from: "up".into(),
        to: "origin".into(),
    });
    c.done(Request::SetRemoteUrl {
        name: "origin".into(),
        url: remote.to_string_lossy().into(),
    });
    assert_eq!(
        c.refs()
            .remotes
            .iter()
            .map(|r| r.name.clone())
            .collect::<Vec<_>>(),
        vec!["origin"]
    );
    for bad in [
        Request::AddRemote {
            name: "-x".into(),
            url: "u".into(),
        },
        Request::AddRemote {
            name: "x".into(),
            url: "--upload-pack=touch /tmp/pwned".into(),
        },
    ] {
        assert_eq!(c.call(bad).unwrap_err().code, ErrorCode::BadRequest);
    }
    c.done(Request::Push {
        force: false,
        set_upstream: true,
        tags: false, branch: None });

    // tags
    c.done(Request::CreateTag {
        name: "v2".into(),
        target: "HEAD".into(),
        message: Some("release two".into()),
    });
    c.done(Request::CreateTag {
        name: "light".into(),
        target: "HEAD~1".into(),
        message: None,
    });
    let tags: Vec<String> = c.refs().tags.iter().map(|t| t.name.clone()).collect();
    assert!(tags.contains(&"v2".into()) && tags.contains(&"light".into()));
    assert_eq!(env.git(&r, &["cat-file", "-t", "v2"]), "tag");
    assert_eq!(env.git(&r, &["cat-file", "-t", "light"]), "commit");
    c.done(Request::PushTag {
        name: "v2".into(),
        remote: None,
        delete: false,
    });
    assert!(env
        .git(&r, &["ls-remote", "--tags", "origin"])
        .contains("refs/tags/v2"));
    c.done(Request::PushTag {
        name: "v2".into(),
        remote: Some("origin".into()),
        delete: true,
    });
    assert!(!env
        .git(&r, &["ls-remote", "--tags", "origin"])
        .contains("refs/tags/v2"));
    c.done(Request::DeleteTag {
        name: "light".into(),
    });
    assert!(!c.refs().tags.iter().any(|t| t.name == "light"));

    // push --follow-tags sends annotated tags reachable from the pushed commits
    env.write(&r.join("x.txt"), "x\n");
    c.done(Request::Stage {
        paths: vec!["x.txt".into()],
    });
    c.done(Request::Commit {
        message: "x".into(),
        amend: false,
        sign_off: true,
        no_verify: false,
        sign: None,
    });
    assert!(env
        .git(&r, &["log", "-1", "--format=%B"])
        .contains("Signed-off-by: Test Author <author@example.com>"));
    c.done(Request::CreateTag {
        name: "v3".into(),
        target: "HEAD".into(),
        message: Some("three".into()),
    });
    c.done(Request::Push {
        force: false,
        set_upstream: false,
        tags: true, branch: None });
    assert!(env
        .git(&r, &["ls-remote", "--tags", "origin"])
        .contains("refs/tags/v3"));

    // fetch --prune drops remote branches deleted on the remote
    env.git(&r, &["push", "-q", "origin", "HEAD:refs/heads/doomed"]);
    c.done(Request::Fetch {
        remote: None,
        prune: false,
        refspecs: vec![],
        background: false,
    });
    assert!(c.refs().remotes[0]
        .branches
        .iter()
        .any(|b| b.name == "origin/doomed"));
    env.git(&r, &["push", "-q", "origin", "--delete", "doomed"]);
    env.git(&r, &["update-ref", "refs/remotes/origin/doomed", "HEAD"]);
    c.done(Request::Fetch {
        remote: Some("origin".into()),
        prune: true,
        refspecs: vec![],
        background: false,
    });
    assert!(!c.refs().remotes[0]
        .branches
        .iter()
        .any(|b| b.name == "origin/doomed"));

    // ignore
    env.write(&r.join("debug.log"), "noise\n");
    assert!(c.status().unstaged.iter().any(|f| f.path == "debug.log"));
    c.done(Request::Ignore {
        pattern: "*.log".into(),
    });
    assert!(!c.status().unstaged.iter().any(|f| f.path == "debug.log"));
    assert!(std::fs::read_to_string(r.join(".gitignore"))
        .unwrap()
        .ends_with("*.log\n"));

    // a failing pre-commit hook blocks the commit unless no_verify
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let hook = r.join(".git/hooks/pre-commit");
        std::fs::write(&hook, "#!/bin/sh\necho blocked by hook >&2\nexit 1\n").unwrap();
        std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
        c.done(Request::Stage {
            paths: vec![".gitignore".into()],
        });
        let err = c
            .call(Request::Commit {
                message: "ignore logs".into(),
                amend: false,
                sign_off: false,
                no_verify: false,
                sign: None,
            })
            .unwrap_err();
        assert!(err.message.contains("blocked by hook"), "{}", err.message);
        c.done(Request::Commit {
            message: "ignore logs".into(),
            amend: false,
            sign_off: false,
            no_verify: true,
            sign: None,
        });
        std::fs::remove_file(hook).unwrap();
    }

    // stash: only some paths, sha checks, clear
    env.write(&r.join("a.txt"), "stash me\n");
    env.write(&r.join("b.txt"), "keep me\n");
    c.done(Request::StashSave {
        message: Some("only a".into()),
        include_untracked: false,
        paths: Some(vec!["a.txt".into()]),
    });
    let left: Vec<(String, ChangeKind)> = kinds(&c.status().unstaged)
        .into_iter()
        .filter(|(p, _)| p != ".gitignore")
        .collect();
    assert_eq!(left, vec![("b.txt".into(), ChangeKind::Modified)]);
    let stash = c.refs().stashes[0].clone();
    let err = c
        .call(Request::StashDrop {
            index: 0,
            sha: Some("0".repeat(40)),
        })
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Conflict);
    c.done(Request::StashApply {
        index: 0,
        sha: Some(stash.sha.clone()),
    });
    assert_eq!(
        std::fs::read_to_string(r.join("a.txt")).unwrap(),
        "stash me\n"
    );
    c.done(Request::StashSave {
        message: None,
        include_untracked: false,
        paths: None,
    });
    assert_eq!(c.refs().stashes.len(), 2);
    c.done(Request::StashClear);
    assert!(c.refs().stashes.is_empty());

    // remove the remote last
    c.done(Request::RemoveRemote {
        name: "origin".into(),
    });
    assert!(c.refs().remotes.is_empty());
}

#[test]
fn pull_modes() {
    let env = Env::new();
    let r = sample_repo(&env);
    let remote = env.base.join("remote.git");
    env.git(
        &env.base,
        &["init", "-q", "--bare", remote.to_str().unwrap()],
    );
    env.git(&r, &["remote", "add", "origin", remote.to_str().unwrap()]);
    env.git(&r, &["push", "-q", "-u", "origin", "main"]);
    let other = env.base.join("other");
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
    env.write(&r.join("mine.txt"), "m\n");
    env.git(&r, &["add", "."]);
    env.git(&r, &["commit", "-q", "-m", "mine"]);
    let mut c = env.serve(&[]);
    c.open(&r);

    let err = c
        .call(Request::Pull {
            mode: PullMode::FastForwardOnly,
        })
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::GitFailed, "{err:?}");
    c.done(Request::Pull {
        mode: PullMode::Rebase,
    });
    let rows = c.log();
    assert_eq!(rows[0].summary, "mine");
    assert_eq!(rows[1].summary, "theirs");
    assert_eq!(rows[0].parents.len(), 1, "rebased, not merged");
}

#[test]
fn graph_order_by_commit_and_author_date() {
    let env = Env::new();
    let r = env.base.join("dates");
    std::fs::create_dir_all(&r).unwrap();
    env.git(&r, &["init", "-q"]);
    // runs git with fixed author and committer dates (seconds)
    let at = |args: &[&str], author: i64, committer: i64| {
        let mut c = Command::new("git");
        env.git_env(&mut c);
        let out = c
            .current_dir(&r)
            .env("GIT_AUTHOR_DATE", format!("@{author} +0000"))
            .env("GIT_COMMITTER_DATE", format!("@{committer} +0000"))
            .args(args)
            .output()
            .unwrap();
        assert!(out.status.success(), "{args:?}: {out:?}");
    };
    let commit = |msg: &str, author: i64, committer: i64| {
        env.write(&r.join(format!("{msg}.txt")), msg);
        env.git(&r, &["add", "."]);
        at(&["commit", "-q", "-m", msg], author, committer);
    };
    commit("base", 1000, 1000);
    env.git(&r, &["checkout", "-q", "-b", "topic"]);
    // rebased onto newer commit dates; authored long ago
    commit("t1", 1500, 3000);
    commit("t2", 1600, 3500);
    env.git(&r, &["checkout", "-q", "main"]);
    commit("m1", 2000, 2000);
    commit("m2", 3200, 3200);
    at(&["merge", "-q", "--no-ff", "-m", "merge", "topic"], 4000, 4000);

    let mut c = env.serve(&[]);
    let info = c.open(&r);
    assert_eq!(info.order, GraphOrder::Topo);
    let summaries = |c: &mut Client| -> Vec<String> {
        c.log().into_iter().map(|row| row.summary).collect()
    };
    let git_order = |flag: &str| -> Vec<String> {
        env.git(&r, &["log", flag, "--format=%s", "--all"])
            .lines()
            .map(str::to_string)
            .collect()
    };
    // topo: the merged branch right under its merge
    assert_eq!(summaries(&mut c), ["merge", "t2", "t1", "m2", "m1", "base"]);

    c.done(Request::SetGraphOrder {
        order: GraphOrder::CommitDate,
    });
    c.event("RefsChanged after order", |e| {
        matches!(e, Event::RefsChanged { total: 6 })
    });
    let by_commit = summaries(&mut c);
    assert_eq!(by_commit, ["merge", "t2", "m2", "t1", "m1", "base"]);
    assert_eq!(by_commit, git_order("--date-order"));

    c.done(Request::SetGraphOrder {
        order: GraphOrder::AuthorDate,
    });
    let by_author = summaries(&mut c);
    assert_eq!(by_author, ["merge", "m2", "m1", "t2", "t1", "base"]);
    assert_eq!(by_author, git_order("--author-date-order"));

    // the filter keeps the order, and the order survives ref changes
    c.done(Request::SetGraphFilter {
        hidden: vec!["topic".into()],
        solo: vec![],
    });
    assert_eq!(summaries(&mut c), by_author);
    commit("m3", 900, 5000);
    c.event("RefsChanged after commit", |e| {
        matches!(e, Event::RefsChanged { total: 7 })
    });
    assert_eq!(summaries(&mut c)[0], "m3", "children still come first");

    // a new open starts in topo order again (the order is per open repo)
    assert_eq!(c.open(&r).order, GraphOrder::Topo);
}

#[test]
fn graph_filter_scan_clone_init() {
    let env = Env::new();
    let r = sample_repo(&env);
    env.git(&r, &["checkout", "-q", "-b", "side", "HEAD~3"]);
    env.write(&r.join("side.txt"), "s\n");
    env.git(&r, &["add", "."]);
    env.git(&r, &["commit", "-q", "-m", "side work"]);
    env.git(&r, &["checkout", "-q", "main"]);
    let mut c = env.serve(&[]);
    c.open(&r);
    assert_eq!(c.log().len(), 7);

    c.done(Request::SetGraphFilter {
        hidden: vec!["side".into()],
        solo: vec![],
    });
    c.event("RefsChanged after filter", |e| {
        matches!(e, Event::RefsChanged { total: 6 })
    });
    let rows = c.log();
    assert_eq!(rows.len(), 6);
    assert!(!rows.iter().any(|r| r.summary == "side work"));
    assert!(
        c.refs().local.iter().any(|b| b.name == "side"),
        "the sidebar still lists it"
    );

    c.done(Request::SetGraphFilter {
        hidden: vec![],
        solo: vec!["side".into()],
    });
    let rows = c.log();
    // side's history plus HEAD (main), which is always shown
    assert!(rows.iter().any(|r| r.summary == "side work"));
    assert!(rows.iter().any(|r| r.summary.starts_with("Merge")));
    c.done(Request::SetGraphFilter {
        hidden: vec!["main".into()],
        solo: vec![],
    });
    assert!(
        c.log().iter().any(|r| r.summary.starts_with("Merge")),
        "HEAD is never hidden"
    );
    c.done(Request::SetGraphFilter {
        hidden: vec![],
        solo: vec![],
    });
    assert_eq!(c.log().len(), 7);

    // scan, init, clone
    match c.ok(Request::ScanRepos {
        path: env.base.to_string_lossy().into(),
        depth: 2,
    }) {
        Response::Repos { paths } => {
            assert!(
                paths.iter().any(|p| p.ends_with("repo with space")),
                "{paths:?}"
            );
        }
        other => panic!("{other:?}"),
    }
    let fresh = env.base.join("fresh repo");
    match c.ok(Request::Init {
        path: fresh.to_string_lossy().into(),
    }) {
        Response::Done { summary } => assert!(summary.unwrap().ends_with("fresh repo")),
        other => panic!("{other:?}"),
    }
    assert!(fresh.join(".git").is_dir());
    let clone_dir = env.base.join("clone of repo");
    let id = c.start(Request::Clone {
        url: r.to_string_lossy().into(),
        dir: clone_dir.to_string_lossy().into(),
    });
    c.wait(id).unwrap();
    assert!(clone_dir.join("a.txt").exists());
    assert_eq!(
        c.call(Request::Clone {
            url: r.to_string_lossy().into(),
            dir: clone_dir.to_string_lossy().into()
        })
        .unwrap_err()
        .code,
        ErrorCode::BadRequest
    );
    assert_eq!(
        c.call(Request::Clone {
            url: "-uevil".into(),
            dir: env.base.join("x").to_string_lossy().into()
        })
        .unwrap_err()
        .code,
        ErrorCode::BadRequest
    );
}

#[test]
fn concurrent_writes_are_serialized() {
    let env = Env::new();
    let files: Vec<(String, String)> = (0..12)
        .map(|i| (format!("f{i}.txt"), format!("{i}\n")))
        .collect();
    let refs: Vec<(&str, &str)> = files
        .iter()
        .map(|(a, b)| (a.as_str(), b.as_str()))
        .collect();
    let r = repo_with(&env, "busy", &refs);
    for (p, _) in &files {
        env.write(&r.join(p), "changed\n");
    }
    let mut c = env.serve(&[]);
    c.open(&r);
    // fire every stage at once; none may fail on index.lock
    let ids: Vec<u64> = files
        .iter()
        .map(|(p, _)| {
            c.start(Request::Stage {
                paths: vec![p.clone()],
            })
        })
        .collect();
    for id in ids {
        c.wait(id).unwrap();
    }
    assert_eq!(c.status().staged.len(), files.len());
}

#[cfg(unix)]
#[test]
fn cancel_stops_a_hanging_commit_hook() {
    let env = Env::new();
    let r = repo_with(&env, "hook", &[("a.txt", "a\n")]);
    use std::os::unix::fs::PermissionsExt;
    let hook = r.join(".git/hooks/pre-commit");
    std::fs::write(&hook, "#!/bin/sh\nsleep 60\n").unwrap();
    std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    env.write(&r.join("a.txt"), "b\n");
    env.git(&r, &["add", "."]);
    let mut c = env.serve(&[]);
    c.open(&r);
    let id = c.start(Request::Commit {
        message: "waits".into(),
        amend: false,
        sign_off: false,
        no_verify: false,
        sign: None,
    });
    std::thread::sleep(Duration::from_millis(500));
    let t = Instant::now();
    c.send(&ClientMsg::Cancel { id });
    assert_eq!(c.wait(id).unwrap_err().code, ErrorCode::Cancelled);
    assert!(t.elapsed() < Duration::from_secs(5));
    // the repository is usable right after
    assert_eq!(c.status().staged.len(), 1);

    // a cancel that arrives before the request runs any git still counts
    let id = c.start(Request::Commit {
        message: "never".into(),
        amend: false,
        sign_off: false,
        no_verify: false,
        sign: None,
    });
    c.send(&ClientMsg::Cancel { id });
    let res = c.wait(id);
    assert!(
        matches!(res, Err(ref e) if e.code == ErrorCode::Cancelled),
        "{res:?}"
    );
}

#[test]
fn shallow_clone_grows_after_deepen() {
    let env = Env::new();
    let src = sample_repo(&env);
    let mut path = src.to_string_lossy().replace('\\', "/");
    if !path.starts_with('/') {
        // a Windows drive path: file:///C:/...
        path.insert(0, '/');
    }
    let url = format!("file://{path}");
    let shallow = env.base.join("shallow");
    env.git(
        &env.base,
        &[
            "clone",
            "-q",
            "--depth",
            "1",
            "--no-single-branch",
            &url,
            shallow.to_str().unwrap(),
        ],
    );
    let mut c = env.serve(&[]);
    let info = c.open(&shallow);
    let before = info.commit_count;
    c.quiet(Duration::from_millis(400));
    // refs do not move, only .git/shallow does; the graph must still grow
    env.git(&shallow, &["fetch", "-q", "--unshallow"]);
    let e = c.event("RefsChanged after unshallow", |e| {
        matches!(e, Event::RefsChanged { .. })
    });
    let Event::RefsChanged { total } = e else {
        unreachable!()
    };
    assert!(total > before, "{before} -> {total}");
    assert_eq!(c.log().last().unwrap().summary, "c1");
}

/// Summary of the commit the HEAD chip is on (row order among tips made in
/// the same second is not fixed).
fn head_summary(c: &mut Client) -> String {
    c.log()
        .into_iter()
        .find(|r| r.refs.iter().any(|l| l.kind == RefKind::Head))
        .map(|r| r.summary)
        .expect("a HEAD row")
}

#[test]
fn push_named_branch_and_delete_remote_branch() {
    let env = Env::new();
    let r = sample_repo(&env);
    let remote = env.base.join("remote.git");
    env.git(&env.base, &["init", "-q", "--bare", remote.to_str().unwrap()]);
    env.git(&r, &["remote", "add", "origin", remote.to_str().unwrap()]);
    let mut c = env.serve(&[]);
    c.open(&r);
    let ls = |env: &Env| env.git(&r, &["ls-remote", "origin"]);

    // push a branch that is not checked out, setting its upstream
    let id = c.start(Request::Push {
        force: false,
        set_upstream: true,
        tags: false,
        branch: Some("feature".into()),
    });
    c.wait(id).unwrap();
    assert!(c.progress.iter().any(|(pid, _)| *pid == id));
    assert!(ls(&env).contains("refs/heads/feature"));
    let feature = c.refs().local.into_iter().find(|b| b.name == "feature").unwrap();
    assert_eq!(feature.upstream.as_deref(), Some("origin/feature"));
    assert!(!ls(&env).contains("refs/heads/main"), "only the named branch went");

    // a branch whose upstream has another name pushes to that upstream
    env.git(&r, &["push", "-q", "origin", "main:refs/heads/remote-name"]);
    env.git(&r, &["fetch", "-q", "origin"]);
    env.git(&r, &["branch", "-q", "--track", "loc", "origin/remote-name"]);
    env.git(&r, &["checkout", "-q", "loc"]);
    env.write(&r.join("loc.txt"), "l\n");
    env.git(&r, &["add", "."]);
    env.git(&r, &["commit", "-q", "-m", "on loc"]);
    env.git(&r, &["checkout", "-q", "main"]);
    c.done(Request::Push {
        force: false,
        set_upstream: false,
        tags: false,
        branch: Some("loc".into()),
    });
    let loc_sha = env.git(&r, &["rev-parse", "loc"]);
    assert!(ls(&env).contains(&format!("{loc_sha}\trefs/heads/remote-name")), "{}", ls(&env));
    assert!(!ls(&env).contains("refs/heads/loc"));

    assert_eq!(
        c.call(Request::Push {
            force: false,
            set_upstream: false,
            tags: false,
            branch: Some("nope".into())
        })
        .unwrap_err()
        .code,
        ErrorCode::NotFound
    );
    assert_eq!(
        c.call(Request::Push {
            force: false,
            set_upstream: false,
            tags: false,
            branch: Some("--all".into())
        })
        .unwrap_err()
        .code,
        ErrorCode::BadRequest
    );

    // deleting the remote branch leaves a tag of the same name alone
    env.git(&r, &["tag", "feature", "main"]);
    env.git(&r, &["push", "-q", "origin", "refs/tags/feature"]);
    let id = c.start(Request::DeleteRemoteBranch {
        remote: "origin".into(),
        name: "feature".into(),
    });
    c.wait(id).unwrap();
    let after = ls(&env);
    assert!(!after.contains("refs/heads/feature"), "{after}");
    assert!(after.contains("refs/tags/feature"), "{after}");
    for (remote, name) in [("origin", "-d"), ("--mirror", "x")] {
        assert_eq!(
            c.call(Request::DeleteRemoteBranch {
                remote: remote.into(),
                name: name.into()
            })
            .unwrap_err()
            .code,
            ErrorCode::BadRequest
        );
    }
}

#[test]
fn fetch_pr_head_by_refspec_after_fork_is_gone() {
    let env = Env::new();
    let r = sample_repo(&env);
    let remote = env.base.join("upstream.git");
    env.git(
        &env.base,
        &["init", "-q", "--bare", remote.to_str().unwrap()],
    );
    env.git(&r, &["remote", "add", "origin", remote.to_str().unwrap()]);
    env.git(&r, &["push", "-q", "origin", "main"]);

    // a contributor's fork pushes a PR head into the forge's refs/pull/7/head,
    // then the fork is deleted
    let fork = env.base.join("fork");
    env.git(
        &env.base,
        &["clone", "-q", remote.to_str().unwrap(), fork.to_str().unwrap()],
    );
    env.write(&fork.join("pr.txt"), "from the fork\n");
    env.git(&fork, &["add", "."]);
    env.git(&fork, &["commit", "-q", "-m", "PR work"]);
    let pr_sha = env.git(&fork, &["rev-parse", "HEAD"]);
    env.git(&fork, &["push", "-q", "origin", "HEAD:refs/pull/7/head"]);
    std::fs::remove_dir_all(&fork).unwrap();

    let mut c = env.serve(&[]);
    c.open(&r);
    let id = c.start(Request::Fetch {
        remote: Some("origin".into()),
        prune: false,
        refspecs: vec!["+refs/pull/7/head:refs/remotes/origin/pr/7".into()],
        background: false,
    });
    c.wait(id).unwrap();
    assert!(c.refs().remotes[0]
        .branches
        .iter()
        .any(|b| b.name == "origin/pr/7"));
    c.done(Request::CreateBranch {
        name: "pr-7".into(),
        start: Some("origin/pr/7".into()),
        checkout: true,
    });
    assert_eq!(env.git(&r, &["rev-parse", "HEAD"]), pr_sha);
    assert_eq!(env.git(&r, &["branch", "--show-current"]), "pr-7");
    assert!(r.join("pr.txt").exists());

    // a force-pushed PR head is picked up again (the "+")
    let fork2 = env.base.join("fork2");
    env.git(
        &env.base,
        &["clone", "-q", remote.to_str().unwrap(), fork2.to_str().unwrap()],
    );
    env.write(&fork2.join("pr.txt"), "rewritten\n");
    env.git(&fork2, &["add", "."]);
    env.git(&fork2, &["commit", "-q", "-m", "PR rewritten"]);
    let new_sha = env.git(&fork2, &["rev-parse", "HEAD"]);
    env.git(&fork2, &["push", "-q", "-f", "origin", "HEAD:refs/pull/7/head"]);
    c.done(Request::Fetch {
        remote: Some("origin".into()),
        prune: false,
        refspecs: vec!["+refs/pull/7/head:refs/remotes/origin/pr/7".into()],
        background: false,
    });
    assert_eq!(env.git(&r, &["rev-parse", "origin/pr/7"]), new_sha);

    // refused before git runs
    for (remote, spec) in [
        (Some("origin"), "--upload-pack=touch /tmp/x"),
        (Some("origin"), "+refs/pull/7/head:refs/tags/pr7"),
        (Some("origin"), "refs/pull/*/head:refs/remotes/origin/pr/*"),
        (Some("origin"), "refs/pull/7/head"),
        (None, "+refs/pull/7/head:refs/remotes/origin/pr/7"),
    ] {
        let err = c
            .call(Request::Fetch {
                remote: remote.map(Into::into),
                prune: false,
                refspecs: vec![spec.into()],
                background: false,
            })
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::BadRequest, "{spec}: {err:?}");
    }
    // a PR that does not exist is git's error
    let err = c
        .call(Request::Fetch {
            remote: Some("origin".into()),
            prune: false,
            refspecs: vec!["+refs/pull/99/head:refs/remotes/origin/pr/99".into()],
            background: false,
        })
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::GitFailed, "{err:?}");
}
