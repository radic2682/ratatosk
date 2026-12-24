// ───────── submodules, worktrees, LFS, signing, merge editor, rebase-merges, gitflow ─────────
// (included into e2e.rs so the harness there is shared)

fn allow_file_protocol(env: &Env) {
    let mut cfg = std::fs::read_to_string(&env.gitconfig).unwrap();
    cfg.push_str("[protocol \"file\"]\n\tallow = always\n");
    std::fs::write(&env.gitconfig, cfg).unwrap();
}

fn blob_of(c: &mut Client, rev: Option<&str>, path: &str, max: u32, raw: bool) -> (Vec<u8>, u64, bool, Option<LfsBlob>) {
    match c.ok(Request::Blob {
        rev: rev.map(str::to_string),
        path: path.into(),
        max_bytes: max,
        raw,
    }) {
        Response::Blob {
            data,
            size,
            truncated,
            lfs,
        } => (decode64(&data), size, truncated, lfs),
        other => panic!("{other:?}"),
    }
}

fn decode64(s: &str) -> Vec<u8> {
    let val = |b: u8| -> u32 {
        match b {
            b'A'..=b'Z' => (b - b'A') as u32,
            b'a'..=b'z' => (b - b'a' + 26) as u32,
            b'0'..=b'9' => (b - b'0' + 52) as u32,
            b'+' => 62,
            _ => 63,
        }
    };
    let mut out = Vec::new();
    for chunk in s.as_bytes().chunks(4) {
        let n = chunk.iter().filter(|&&b| b != b'=').count();
        let mut acc = 0u32;
        for (i, &b) in chunk.iter().enumerate() {
            if b != b'=' {
                acc |= val(b) << (18 - 6 * i);
            }
        }
        let bytes = [(acc >> 16) as u8, (acc >> 8) as u8, acc as u8];
        out.extend_from_slice(&bytes[..n.saturating_sub(1)]);
    }
    out
}

fn encode64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut s = String::new();
    for chunk in data.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = (b[0] as u32) << 16 | (b[1] as u32) << 8 | b[2] as u32;
        for i in 0..4 {
            if i <= chunk.len() {
                s.push(T[(n >> (18 - 6 * i)) as usize & 63] as char);
            } else {
                s.push('=');
            }
        }
    }
    s
}

fn commit_msg(c: &mut Client, message: &str, sign: Option<bool>) -> Result<Response, RpcError> {
    c.call(Request::Commit {
        message: message.into(),
        amend: false,
        sign_off: false,
        no_verify: false,
        sign,
    })
}

fn detail_of(c: &mut Client, sha: &str) -> CommitDetail {
    match c.ok(Request::CommitDetail { sha: sha.into() }) {
        Response::CommitDetail { detail } => detail,
        other => panic!("{other:?}"),
    }
}

fn worktrees(c: &mut Client) -> Vec<Worktree> {
    match c.ok(Request::Worktrees) {
        Response::Worktrees { worktrees } => worktrees,
        other => panic!("{other:?}"),
    }
}

fn same_dir(a: &str, b: &Path) -> bool {
    let a = strip_verbatim(std::fs::canonicalize(a).unwrap());
    let b = strip_verbatim(std::fs::canonicalize(b).unwrap());
    a == b
}

#[test]
fn submodules_listed_updated_marked_and_opened() {
    let env = Env::new();
    allow_file_protocol(&env);
    let lib = repo_with(&env, "lib src", &[("lib.txt", "lib one\n")]);
    let sup = repo_with(&env, "super", &[("top.txt", "top\n")]);
    env.git(
        &sup,
        &["submodule", "add", "-q", lib.to_str().unwrap(), "libs/lib"],
    );
    env.git(&sup, &["commit", "-q", "-m", "add lib"]);
    let recorded = env.git(&lib, &["rev-parse", "HEAD"]);
    let clone = env.base.join("clone");
    env.git(
        &env.base,
        &["clone", "-q", sup.to_str().unwrap(), clone.to_str().unwrap()],
    );

    let mut c = env.serve(&[]);
    let info = c.open(&clone);
    assert_eq!(info.submodules.len(), 1, "{:?}", info.submodules);
    let s = &info.submodules[0];
    assert_eq!(
        (s.path.as_str(), s.name.as_str(), s.status),
        ("libs/lib", "libs/lib", SubmoduleStatus::Uninitialized)
    );
    assert_eq!(s.recorded_sha.as_deref(), Some(recorded.as_str()));
    assert_eq!(s.head_sha, None);
    assert!(s.url.is_some());

    c.done(Request::SubmoduleUpdate {
        paths: vec![],
        init: true,
        recursive: true,
    });
    let s = c.refs().submodules.remove(0);
    assert_eq!(s.status, SubmoduleStatus::Clean);
    assert_eq!(s.head_sha.as_deref(), Some(recorded.as_str()));
    assert!(c.status().unstaged.is_empty());

    // dirty inside the submodule
    let inner = clone.join("libs/lib");
    env.write(&inner.join("lib.txt"), "lib changed\n");
    assert_eq!(c.refs().submodules[0].status, SubmoduleStatus::Modified);
    let st = c.status();
    let f = st.unstaged.iter().find(|f| f.path == "libs/lib").unwrap();
    assert_eq!(f.submodule, Some(SubmoduleStatus::Modified));
    assert!(st.unstaged.iter().all(|f| f.path == "libs/lib"));

    // a new commit checked out in the submodule
    env.git(&inner, &["commit", "-q", "-am", "lib two"]);
    assert_eq!(c.refs().submodules[0].status, SubmoduleStatus::OutOfDate);
    let st = c.status();
    let f = st.unstaged.iter().find(|f| f.path == "libs/lib").unwrap();
    assert_eq!(f.submodule, Some(SubmoduleStatus::OutOfDate));
    c.done(Request::Stage {
        paths: vec!["libs/lib".into()],
    });
    let st = c.status();
    assert!(st.staged[0].submodule.is_some(), "{:?}", st.staged);

    c.done(Request::SubmoduleSync {
        paths: vec!["libs/lib".into()],
        recursive: false,
    });
    assert!(c
        .call(Request::SubmoduleUpdate {
            paths: vec!["../x".into()],
            init: false,
            recursive: false,
        })
        .is_err());

    // opening the submodule is a normal OpenRepo
    let info = c.open(&inner);
    assert_eq!(info.name, "lib");
    assert_eq!(info.commit_count, 2);
    assert!(info.submodules.is_empty());
    assert!(c.status().unstaged.is_empty());
    assert_eq!(c.log()[0].summary, "lib two");
}

#[test]
fn worktrees_list_add_open_remove_prune() {
    let env = Env::new();
    let r = sample_repo(&env);
    let mut c = env.serve(&[]);
    c.open(&r);
    let w = worktrees(&mut c);
    assert_eq!(w.len(), 1);
    assert!(w[0].is_main && w[0].is_current);
    assert_eq!(w[0].branch.as_deref(), Some("main"));

    let one = env.base.join("wt one");
    c.done(Request::WorktreeAdd {
        path: one.to_string_lossy().into_owned(),
        branch: Some("wt-branch".into()),
        new_branch: true,
        start: Some("v1".into()),
    });
    // relative to the work tree root, detached
    c.done(Request::WorktreeAdd {
        path: "../wt-two".into(),
        branch: None,
        new_branch: false,
        start: Some("feature".into()),
    });
    assert_eq!(
        c.call(Request::WorktreeAdd {
            path: "../wt-three".into(),
            branch: None,
            new_branch: true,
            start: None,
        })
        .unwrap_err()
        .code,
        ErrorCode::BadRequest
    );
    let w = worktrees(&mut c);
    assert_eq!(w.len(), 3, "{w:?}");
    let wt1 = w.iter().find(|x| x.branch.as_deref() == Some("wt-branch")).unwrap();
    assert!(same_dir(&wt1.path, &one));
    assert!(!wt1.is_current && !wt1.is_main);
    let wt2 = w.iter().find(|x| x.detached).unwrap();
    assert_eq!(wt2.head.as_deref(), Some(env.git(&r, &["rev-parse", "feature"]).as_str()));

    // open one: it is the current one there, and cannot remove itself
    let info = c.open(&one);
    assert_eq!(info.head_branch.as_deref(), Some("wt-branch"));
    let w = worktrees(&mut c);
    assert!(w.iter().find(|x| x.is_current).unwrap().branch.as_deref() == Some("wt-branch"));
    assert_eq!(
        c.call(Request::WorktreeRemove {
            path: one.to_string_lossy().into_owned(),
            force: false,
        })
        .unwrap_err()
        .code,
        ErrorCode::BadRequest
    );

    c.open(&r);
    env.write(&one.join("dirty.txt"), "x\n");
    assert_eq!(
        c.call(Request::WorktreeRemove {
            path: one.to_string_lossy().into_owned(),
            force: false,
        })
        .unwrap_err()
        .code,
        ErrorCode::GitFailed
    );
    c.done(Request::WorktreeRemove {
        path: one.to_string_lossy().into_owned(),
        force: true,
    });
    assert!(!one.exists());
    std::fs::remove_dir_all(env.base.join("wt-two")).unwrap();
    let w = worktrees(&mut c);
    assert_eq!(w.len(), 2);
    if git_version() >= (2, 31) {
        assert!(w[1].prunable, "{w:?}");
    }
    c.done(Request::WorktreePrune);
    assert_eq!(worktrees(&mut c).len(), 1);
}

const LFS_OID: &str = "b5bb9d8014a0f9b1d61e21e796d78dccdf1352f23cd32812f4850b878ae4944c";

fn pointer(oid: &str, size: u64) -> String {
    format!("version https://git-lfs.github.com/spec/v1\noid sha256:{oid}\nsize {size}\n")
}

/// LFS handling that must work whether or not git-lfs is installed: the
/// filter driver is not configured here, so pointer files are committed as
/// they are.
#[test]
fn lfs_pointers_without_git_lfs() {
    let env = Env::new();
    let real = b"foo\n"; // sha256 = LFS_OID
    let r = repo_with(
        &env,
        "lfs",
        &[
            (".gitattributes", "*.bin filter=lfs diff=lfs merge=lfs -text\n"),
            ("art/pic.bin", &pointer(LFS_OID, real.len() as u64)),
            ("plain.txt", "plain\n"),
        ],
    );
    let mut c = env.serve(&[]);
    let info = c.open(&r);
    let lfs = info.lfs.expect("repository uses LFS");
    assert_eq!(lfs.tracked_patterns, vec!["*.bin".to_string()]);

    // status and commit detail flags
    env.write(&r.join("new.bin"), &pointer(&"a".repeat(64), 9));
    env.write(&r.join("plain.txt"), "plainer\n");
    let st = c.status();
    let flag = |fs: &[FileChange], p: &str| fs.iter().find(|f| f.path == p).unwrap().lfs;
    assert!(flag(&st.unstaged, "new.bin"));
    assert!(!flag(&st.unstaged, "plain.txt"));
    let head = env.git(&r, &["rev-parse", "HEAD"]);
    let d = detail_of(&mut c, &head);
    assert!(flag(&d.files, "art/pic.bin"));
    assert!(!flag(&d.files, ".gitattributes"));

    // a pointer whose object is not here: the pointer comes back
    let (data, size, truncated, info) = blob_of(&mut c, Some("HEAD"), "art/pic.bin", 1 << 20, false);
    let p = pointer(LFS_OID, 4);
    assert_eq!(data, p.as_bytes());
    assert_eq!((size, truncated), (p.len() as u64, false));
    let info = info.unwrap();
    assert_eq!((info.oid.as_str(), info.size, info.smudged), (LFS_OID, 4, false));

    // with the object in the local store it is smudged, git-lfs or not
    let store = r.join(".git/lfs/objects").join(&LFS_OID[..2]).join(&LFS_OID[2..4]);
    std::fs::create_dir_all(&store).unwrap();
    std::fs::write(store.join(LFS_OID), real).unwrap();
    let (data, size, truncated, info) = blob_of(&mut c, Some("HEAD"), "art/pic.bin", 1 << 20, false);
    assert_eq!((data.as_slice(), size, truncated), (&real[..], 4, false));
    assert!(info.unwrap().smudged);
    let (data, size, truncated, _) = blob_of(&mut c, Some(":"), "art/pic.bin", 2, false);
    assert_eq!((data.as_slice(), size, truncated), (&b"fo"[..], 4, true));
    // work tree pointer too; raw leaves it alone
    let (data, _, _, info) = blob_of(&mut c, None, "art/pic.bin", 1 << 20, false);
    assert_eq!(data, real);
    assert!(info.unwrap().smudged);
    let (data, _, _, info) = blob_of(&mut c, None, "art/pic.bin", 1 << 20, true);
    assert_eq!(data, p.as_bytes());
    assert!(!info.unwrap().smudged);
    // ordinary files carry no lfs part
    assert!(blob_of(&mut c, None, "plain.txt", 100, false).3.is_none());

    // the diff of a pointer change says so
    env.write(&r.join("art/pic.bin"), &pointer(&"c".repeat(64), 7));
    assert!(c.diff(DiffTarget::Unstaged, "art/pic.bin").lfs);
    assert!(!c.diff(DiffTarget::Unstaged, "plain.txt").lfs);

    // locks: never available here (no git-lfs, or no remote with locking)
    let err = c.call(Request::LfsLocks).unwrap_err();
    assert_eq!(err.code, ErrorCode::NotFound, "{}", err.message);
    let err = c
        .call(Request::LfsLock {
            path: "art/pic.bin".into(),
        })
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::NotFound, "{}", err.message);

    // a repository without LFS says so
    let plain = repo_with(&env, "nolfs", &[("a.txt", "a\n")]);
    assert!(c.open(&plain).lfs.is_none());
}

fn have_git_lfs() -> bool {
    Command::new("git")
        .args(["lfs", "version"])
        .output()
        .is_ok_and(|o| o.status.success())
}

/// The real thing, with git-lfs: objects from the local store, and
/// downloaded by `git lfs smudge` from a (local path) remote.
#[test]
fn lfs_with_git_lfs_smudges_and_downloads() {
    if !have_git_lfs() {
        eprintln!("git-lfs not installed; skipping");
        return;
    }
    let env = Env::new();
    let mut cfg = std::fs::read_to_string(&env.gitconfig).unwrap();
    cfg.push_str("[filter \"lfs\"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n\tprocess = git-lfs filter-process\n\trequired = true\n");
    std::fs::write(&env.gitconfig, cfg).unwrap();
    let r = repo_with(&env, "lfs real", &[("readme.txt", "hi\n")]);
    env.git(&r, &["lfs", "track", "*.psd"]);
    let content: Vec<u8> = (0..5000u32).map(|i| (i % 251) as u8).collect();
    std::fs::write(r.join("big.psd"), &content).unwrap();
    env.git(&r, &["add", "-A"]);
    env.git(&r, &["commit", "-q", "-m", "art"]);
    let origin = env.base.join("origin.git");
    env.git(&env.base, &["init", "-q", "--bare", origin.to_str().unwrap()]);
    env.git(&r, &["remote", "add", "origin", origin.to_str().unwrap()]);
    env.git(&r, &["lfs", "push", "--all", "origin"]);
    env.git(&r, &["push", "-q", "origin", "main"]);

    let mut c = env.serve(&[]);
    let info = c.open(&r);
    let lfs = info.lfs.unwrap();
    assert!(lfs.installed);
    assert_eq!(lfs.tracked_patterns, vec!["*.psd".to_string()]);
    let (data, size, truncated, info) = blob_of(&mut c, Some("HEAD"), "big.psd", 1 << 20, false);
    assert_eq!((data.len(), size, truncated), (5000, 5000, false));
    assert_eq!(data, content);
    assert!(info.unwrap().smudged);

    // a clone without the objects downloads them through git lfs smudge
    let clone = env.base.join("clone");
    let mut cl = Command::new("git");
    env.git_env(&mut cl);
    let ok = cl
        .env("GIT_LFS_SKIP_SMUDGE", "1")
        .args(["clone", "-q", origin.to_str().unwrap(), clone.to_str().unwrap()])
        .status()
        .unwrap()
        .success();
    assert!(ok);
    c.open(&clone);
    let (data, size, _, info) = blob_of(&mut c, Some("HEAD"), "big.psd", 100, false);
    assert_eq!((data.len(), size), (100, 5000));
    assert_eq!(data, &content[..100]);
    assert!(info.unwrap().smudged);
    // locks: a plain path remote has no locking API
    let err = c.call(Request::LfsLocks).unwrap_err();
    assert_eq!(err.code, ErrorCode::NotFound, "{}", err.message);
}

fn have_ssh_keygen() -> bool {
    Command::new("ssh-keygen")
        .arg("-?")
        .stdin(Stdio::null())
        .output()
        .is_ok()
}

fn ssh_key(env: &Env, name: &str, passphrase: &str) -> (PathBuf, String) {
    let key = env.base.join(name);
    let out = Command::new("ssh-keygen")
        .args(["-q", "-t", "ed25519", "-C", "author@example.com", "-N", passphrase, "-f"])
        .arg(&key)
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let public = std::fs::read_to_string(key.with_extension("pub")).unwrap();
    (key, public.trim().to_string())
}

#[test]
fn commit_signing_and_signature_status() {
    if !have_ssh_keygen() {
        eprintln!("ssh-keygen not installed; skipping");
        return;
    }
    let env = Env::new();
    let r = repo_with(&env, "signed", &[("a.txt", "a\n")]);
    let (key, public) = ssh_key(&env, "signkey", "");
    let allowed = env.base.join("allowed_signers");
    std::fs::write(&allowed, format!("author@example.com {public}\n")).unwrap();
    let key_s = key.to_string_lossy().replace('\\', "/");
    let allowed_s = allowed.to_string_lossy().replace('\\', "/");
    for (k, v) in [
        ("gpg.format", "ssh"),
        ("user.signingkey", key_s.as_str()),
        ("gpg.ssh.allowedSignersFile", allowed_s.as_str()),
    ] {
        env.git(&r, &["config", k, v]);
    }
    let mut c = env.serve(&[]);
    c.open(&r);

    let base = env.git(&r, &["rev-parse", "HEAD"]);
    let sig = detail_of(&mut c, &base).signature.unwrap();
    assert_eq!(sig.status, SignatureStatus::None);

    let mut n = 0;
    let mut commit = |c: &mut Client, sign: Option<bool>| -> Result<String, RpcError> {
        n += 1;
        env.write(&r.join("a.txt"), &format!("a{n}\n"));
        c.done(Request::Stage {
            paths: vec!["a.txt".into()],
        });
        commit_msg(c, &format!("change {n}"), sign)?;
        Ok(env.git(&r, &["rev-parse", "HEAD"]))
    };
    let sha = commit(&mut c, Some(true)).unwrap();
    let sig = detail_of(&mut c, &sha).signature.unwrap();
    assert_eq!(sig.status, SignatureStatus::Good, "{sig:?}");
    assert_eq!(sig.signer.as_deref(), Some("author@example.com"));
    assert!(sig.key.as_deref().is_some_and(|k| k.starts_with("SHA256:")), "{sig:?}");

    env.git(&r, &["config", "commit.gpgsign", "true"]);
    let sha = commit(&mut c, None).unwrap();
    assert_eq!(detail_of(&mut c, &sha).signature.unwrap().status, SignatureStatus::Good);
    let sha = commit(&mut c, Some(false)).unwrap();
    assert_eq!(detail_of(&mut c, &sha).signature.unwrap().status, SignatureStatus::None);

    // a signer nobody allowed: the signature cannot be checked
    std::fs::write(&allowed, "").unwrap();
    let sha = commit(&mut c, Some(true)).unwrap();
    let st = detail_of(&mut c, &sha).signature.unwrap().status;
    assert!(
        matches!(st, SignatureStatus::UnknownKey | SignatureStatus::Untrusted),
        "{st:?}"
    );

    // a key that needs a passphrase cannot be used unattended (unix: the
    // server's git has no terminal to ask on)
    #[cfg(unix)]
    {
        let (locked, _) = ssh_key(&env, "lockedkey", "secret words");
        env.git(&r, &["config", "user.signingkey", locked.to_str().unwrap()]);
        let mut c = env.serve(&[("SSH_AUTH_SOCK", ""), ("DISPLAY", ""), ("SSH_ASKPASS", "")]);
        c.open(&r);
        let before = env.git(&r, &["rev-parse", "HEAD"]);
        let err = commit(&mut c, Some(true)).unwrap_err();
        assert_eq!(err.code, ErrorCode::GitFailed);
        assert!(err.message.starts_with("signing failed"), "{}", err.message);
        assert_eq!(env.git(&r, &["rev-parse", "HEAD"]), before);
    }
}

#[test]
fn merge_editor_stages_and_write_file() {
    let env = Env::new();
    let r = repo_with(&env, "merge3", &[("song.txt", "base\n")]);
    env.git(&r, &["checkout", "-q", "-b", "other"]);
    env.write(&r.join("song.txt"), "theirs\n");
    env.write(&r.join("both.txt"), "added there\n");
    env.git(&r, &["add", "-A"]);
    env.git(&r, &["commit", "-q", "-m", "other side"]);
    env.git(&r, &["checkout", "-q", "main"]);
    env.write(&r.join("song.txt"), "ours\n");
    env.write(&r.join("both.txt"), "added here\n");
    env.git(&r, &["add", "-A"]);
    env.git(&r, &["commit", "-q", "-m", "this side"]);
    let mut c = env.serve(&[]);
    c.open(&r);
    let err = c
        .call(Request::Merge {
            branch: "other".into(),
            mode: Default::default(),
        })
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Conflict);

    for (rev, want) in [(":1", "base\n"), (":2", "ours\n"), (":3", "theirs\n")] {
        let (data, ..) = blob_of(&mut c, Some(rev), "song.txt", 1000, false);
        assert_eq!(String::from_utf8(data).unwrap(), want, "{rev}");
    }
    // added on both sides: no base stage
    let err = c
        .call(Request::Blob {
            rev: Some(":1".into()),
            path: "both.txt".into(),
            max_bytes: 100,
            raw: false,
        })
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::NotFound);
    let (data, ..) = blob_of(&mut c, Some(":3"), "both.txt", 1000, false);
    assert_eq!(data, b"added there\n");

    // the merged result, written and staged
    c.done(Request::WriteFile {
        path: "song.txt".into(),
        content_base64: encode64("ours\ntheirs\n".as_bytes()),
        stage: true,
    });
    assert_eq!(std::fs::read_to_string(r.join("song.txt")).unwrap(), "ours\ntheirs\n");
    let st = c.status();
    assert!(st.staged.iter().any(|f| f.path == "song.txt"));
    assert!(!st.unstaged.iter().any(|f| f.path == "song.txt"));
    assert!(st.unstaged.iter().any(|f| f.path == "both.txt" && f.kind == ChangeKind::Conflicted));
    // written without staging
    c.done(Request::WriteFile {
        path: "both.txt".into(),
        content_base64: encode64(b"added both\n"),
        stage: false,
    });
    assert!(c.status().unstaged.iter().any(|f| f.path == "both.txt" && f.kind == ChangeKind::Conflicted));
    for bad in ["../outside.txt", ".git/config", "song.txt/x"] {
        let err = c
            .call(Request::WriteFile {
                path: bad.into(),
                content_base64: encode64(b"x"),
                stage: false,
            })
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::BadRequest, "{bad}: {}", err.message);
    }
    assert!(!env.base.join("outside.txt").exists());
    let err = c
        .call(Request::WriteFile {
            path: "x.txt".into(),
            content_base64: "not base64!".into(),
            stage: false,
        })
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::BadRequest);
}

/// work: w1 ─┬─ w2 ─ M ─ w3      (M merges side: s1 ─ s2, branched after w1)
///           └ s1 ─ s2 ┘
/// base gains b1 after the branch point.
fn merges_repo(env: &Env) -> PathBuf {
    let r = repo_with(env, "rebase merges", &[("base.txt", "base\n")]);
    env.git(&r, &["branch", "base"]);
    env.git(&r, &["checkout", "-q", "-b", "work"]);
    let commit = |file: &str, subject: &str| {
        env.write(&r.join(file), &format!("{subject}\n"));
        env.git(&r, &["add", "-A"]);
        env.git(&r, &["commit", "-q", "-m", subject]);
    };
    commit("w1.txt", "w1");
    env.git(&r, &["checkout", "-q", "-b", "side"]);
    commit("s1.txt", "s1");
    commit("s2.txt", "s2");
    env.git(&r, &["checkout", "-q", "work"]);
    commit("w2.txt", "w2");
    env.git(&r, &["merge", "-q", "--no-ff", "--no-edit", "side"]);
    commit("w3.txt", "w3");
    env.git(&r, &["checkout", "-q", "base"]);
    commit("b1.txt", "b1");
    env.git(&r, &["checkout", "-q", "work"]);
    r
}

fn merge_plan(c: &mut Client) -> Result<(Vec<PlanCommit>, Vec<PlanLine>), RpcError> {
    match c.call(Request::RebasePlan {
        onto: "base".into(),
        keep_merges: true,
    })? {
        Response::RebasePlan { commits, lines, .. } => Ok((commits, lines)),
        other => panic!("{other:?}"),
    }
}

#[test]
fn rebase_keeping_merges() {
    let env = Env::new();
    let r = merges_repo(&env);
    let mut c = env.serve(&[]);
    c.open(&r);
    let head_before = env.git(&r, &["rev-parse", "HEAD"]);
    assert_eq!(
        c.call(Request::RebasePlan {
            onto: "base".into(),
            keep_merges: false,
        })
        .unwrap_err()
        .code,
        ErrorCode::BadRequest
    );
    let (commits, lines) = merge_plan(&mut c).unwrap();
    // planning changed nothing
    assert_eq!(env.git(&r, &["rev-parse", "HEAD"]), head_before);
    assert_eq!(c.status().operation, None);
    assert!(!r.join(".git/rebase-merge").exists());
    assert!(!r.join(".git/ratatosk-rebase-plan").exists());

    let kinds: Vec<PlanLineKind> = lines.iter().map(|l| l.kind).collect();
    assert!(kinds.contains(&PlanLineKind::Label));
    assert!(kinds.contains(&PlanLineKind::Reset));
    let merge_line = lines.iter().find(|l| l.kind == PlanLineKind::Merge).unwrap();
    assert!(merge_line.line.starts_with("merge -C "), "{}", merge_line.line);
    let subjects: Vec<(&str, bool)> = commits.iter().map(|c| (c.summary.as_str(), c.merge)).collect();
    assert_eq!(subjects.iter().filter(|(_, m)| *m).count(), 1, "{subjects:?}");
    let mut picks: Vec<&str> = subjects.iter().filter(|(_, m)| !m).map(|(s, _)| *s).collect();
    picks.sort();
    assert_eq!(picks, vec!["s1", "s2", "w1", "w2", "w3"]);
    let sha = |s: &str| commits.iter().find(|c| c.summary == s).unwrap().sha.clone();
    let seg = |s: &str| lines.iter().find(|l| l.sha.as_deref() == Some(sha(s).as_str())).unwrap().segment;
    assert_eq!(seg("s1"), seg("s2"));
    assert_ne!(seg("w1"), seg("w3"));

    // a dirty work tree cannot be planned (git would refuse the rebase)
    env.write(&r.join("w1.txt"), "dirty\n");
    assert_eq!(merge_plan(&mut c).unwrap_err().code, ErrorCode::BadRequest);
    env.git(&r, &["checkout", "--", "w1.txt"]);

    // steps in plan order, with s2 before s1 and w3 reworded
    let mut order: Vec<String> = lines
        .iter()
        .filter(|l| l.kind == PlanLineKind::Pick)
        .map(|l| l.sha.clone().unwrap())
        .collect();
    let i1 = order.iter().position(|s| *s == sha("s1")).unwrap();
    let i2 = order.iter().position(|s| *s == sha("s2")).unwrap();
    order.swap(i1, i2);
    let steps = |order: &[String]| -> Vec<RebaseStep> {
        order
            .iter()
            .map(|s| RebaseStep {
                sha: s.clone(),
                action: if *s == sha("w3") {
                    RebaseAction::Reword
                } else {
                    RebaseAction::Pick
                },
                message: (*s == sha("w3")).then(|| "w3 reworded".to_string()),
            })
            .collect()
    };
    let run = |c: &mut Client, steps: Vec<RebaseStep>| {
        c.call(Request::RebaseInteractive {
            onto: "base".into(),
            steps,
            keep_merges: true,
        })
    };
    // refusals first: a merge in the steps, a move across segments
    let mut with_merge = steps(&order);
    with_merge.push(RebaseStep {
        sha: sha_of_merge(&commits),
        action: RebaseAction::Pick,
        message: None,
    });
    assert_eq!(run(&mut c, with_merge).unwrap_err().code, ErrorCode::BadRequest);
    let mut across = order.clone();
    let w3 = across.iter().position(|s| *s == sha("w3")).unwrap();
    let moved = across.remove(w3);
    across.insert(0, moved);
    assert_eq!(run(&mut c, steps(&across)).unwrap_err().code, ErrorCode::BadRequest);
    assert_eq!(env.git(&r, &["rev-parse", "HEAD"]), head_before);

    run(&mut c, steps(&order)).unwrap();
    assert_eq!(c.status().operation, None);
    let log = env.git(&r, &["log", "--format=%s", "base..work"]);
    let log: Vec<&str> = log.lines().collect();
    assert_eq!(log[0], "w3 reworded");
    assert_eq!(log.len(), 6, "{log:?}");
    assert_eq!(env.git(&r, &["rev-list", "--count", "--merges", "base..work"]), "1");
    // s2 now comes before s1 on the merged side
    let side = env.git(&r, &["log", "--format=%s", "HEAD~1^2", "-2"]);
    assert_eq!(side, "s1\ns2");
    assert!(Command::new("git")
        .current_dir(&r)
        .args(["merge-base", "--is-ancestor", "base", "work"])
        .status()
        .unwrap()
        .success());
    assert!(!r.join(".git/ratatosk-rebase").exists());

    // and it undoes like any interactive rebase
    let (undo, _) = undo_info(&mut c);
    assert_eq!(undo.unwrap().kind, UndoKind::InteractiveRebase);
    undo_top(&mut c).unwrap();
    assert_eq!(env.git(&r, &["rev-parse", "HEAD"]), head_before);
}

fn sha_of_merge(commits: &[PlanCommit]) -> String {
    commits.iter().find(|c| c.merge).unwrap().sha.clone()
}

fn flow_config(c: &mut Client) -> Option<FlowConfig> {
    match c.ok(Request::FlowConfig) {
        Response::FlowConfig { config } => config,
        other => panic!("{other:?}"),
    }
}

fn commit_file(env: &Env, r: &Path, file: &str, content: &str, subject: &str) {
    env.write(&r.join(file), content);
    env.git(r, &["add", "-A"]);
    env.git(r, &["commit", "-q", "-m", subject]);
}

#[test]
fn gitflow_start_finish_undo_and_conflicts() {
    let env = Env::new();
    let r = repo_with(&env, "flow", &[("app.txt", "v0\n")]);
    let mut c = env.serve(&[]);
    c.open(&r);
    assert_eq!(flow_config(&mut c), None);
    assert_eq!(
        c.call(Request::FlowStart {
            kind: FlowKind::Feature,
            name: "x".into(),
            base: None,
        })
        .unwrap_err()
        .code,
        ErrorCode::BadRequest
    );
    assert_eq!(
        c.call(Request::FlowInit {
            main: "main".into(),
            develop: "main".into(),
            prefixes: FlowPrefixes::default(),
        })
        .unwrap_err()
        .code,
        ErrorCode::BadRequest
    );
    c.done(Request::FlowInit {
        main: "main".into(),
        develop: "develop".into(),
        prefixes: FlowPrefixes {
            version_tag: "v".into(),
            ..FlowPrefixes::default()
        },
    });
    let cfg = flow_config(&mut c).unwrap();
    assert_eq!((cfg.main.as_str(), cfg.develop.as_str(), cfg.source.as_str()), ("main", "develop", "ratatosk"));
    assert_eq!(cfg.prefixes.feature, "feature/");
    assert_eq!(cfg.prefixes.version_tag, "v");
    assert_eq!(env.git(&r, &["rev-parse", "develop"]), env.git(&r, &["rev-parse", "main"]));

    // feature
    c.done(Request::FlowStart {
        kind: FlowKind::Feature,
        name: "login".into(),
        base: None,
    });
    assert_eq!(branch(&env, &r), "feature/login");
    commit_file(&env, &r, "login.txt", "login\n", "add login");
    let feature_sha = head(&env, &r);
    let develop_before = env.git(&r, &["rev-parse", "develop"]);
    c.done(Request::FlowFinish {
        kind: FlowKind::Feature,
        name: "login".into(),
        tag_message: None,
        delete_branch: true,
    });
    assert_eq!(branch(&env, &r), "develop");
    assert_eq!(env.git(&r, &["rev-list", "--count", "--merges", "-1", "develop"]), "1");
    assert_eq!(env.git(&r, &["rev-parse", "develop^2"]), feature_sha);
    assert!(env.git(&r, &["branch", "--list", "feature/login"]).is_empty());

    let (undo, _) = undo_info(&mut c);
    let undo = undo.unwrap();
    assert_eq!(undo.kind, UndoKind::FlowFinish);
    assert!(undo.blocked.is_none(), "{:?}", undo.blocked);
    undo_top(&mut c).unwrap();
    assert_eq!(branch(&env, &r), "feature/login");
    assert_eq!(head(&env, &r), feature_sha);
    assert_eq!(env.git(&r, &["rev-parse", "develop"]), develop_before);
    redo_top(&mut c).unwrap();
    assert_eq!(branch(&env, &r), "develop");
    assert!(env.git(&r, &["branch", "--list", "feature/login"]).is_empty());

    // release: main + tag + develop
    c.done(Request::FlowStart {
        kind: FlowKind::Release,
        name: "1.0".into(),
        base: None,
    });
    let (undo, _) = undo_info(&mut c);
    assert_eq!(undo.unwrap().kind, UndoKind::FlowStart);
    commit_file(&env, &r, "app.txt", "v1\n", "bump to 1.0");
    let main_before = env.git(&r, &["rev-parse", "main"]);
    let develop_before = env.git(&r, &["rev-parse", "develop"]);
    c.done(Request::FlowFinish {
        kind: FlowKind::Release,
        name: "1.0".into(),
        tag_message: Some("First release".into()),
        delete_branch: true,
    });
    assert_eq!(branch(&env, &r), "develop");
    assert_eq!(env.git(&r, &["cat-file", "-t", "v1.0"]), "tag");
    assert_eq!(env.git(&r, &["tag", "-l", "--format=%(contents:subject)", "v1.0"]), "First release");
    assert_eq!(env.git(&r, &["rev-parse", "v1.0^{commit}"]), env.git(&r, &["rev-parse", "main"]));
    assert_eq!(env.git(&r, &["show", "main:app.txt"]), "v1");
    assert_eq!(env.git(&r, &["show", "develop:app.txt"]), "v1");
    undo_top(&mut c).unwrap();
    assert_eq!(branch(&env, &r), "release/1.0");
    assert_eq!(env.git(&r, &["tag", "-l", "v1.0"]), "");
    assert_eq!(env.git(&r, &["rev-parse", "main"]), main_before);
    assert_eq!(env.git(&r, &["rev-parse", "develop"]), develop_before);
    redo_top(&mut c).unwrap();
    assert_eq!(env.git(&r, &["tag", "-l", "v1.0"]), "v1.0");

    // hotfix that conflicts with develop: finish, resolve, finish again
    commit_file(&env, &r, "app.txt", "v1-dev\n", "develop moves on");
    c.done(Request::FlowStart {
        kind: FlowKind::Hotfix,
        name: "1.0.1".into(),
        base: None,
    });
    assert_eq!(env.git(&r, &["rev-parse", "HEAD"]), env.git(&r, &["rev-parse", "main"]));
    commit_file(&env, &r, "app.txt", "v1.0.1\n", "fix");
    env.write(&r.join("stray.txt"), "untracked is fine\n");
    env.write(&r.join("login.txt"), "dirty\n");
    assert_eq!(
        c.call(Request::FlowFinish {
            kind: FlowKind::Hotfix,
            name: "1.0.1".into(),
            tag_message: None,
            delete_branch: false,
        })
        .unwrap_err()
        .code,
        ErrorCode::BadRequest,
        "dirty tree"
    );
    env.git(&r, &["checkout", "--", "login.txt"]);
    let err = c
        .call(Request::FlowFinish {
            kind: FlowKind::Hotfix,
            name: "1.0.1".into(),
            tag_message: None,
            delete_branch: false,
        })
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Conflict, "{}", err.message);
    assert_eq!(c.status().operation.as_deref(), Some("merge"));
    assert_eq!(env.git(&r, &["tag", "-l", "--format=%(contents:subject)", "v1.0.1"]), "Hotfix 1.0.1");
    env.write(&r.join("app.txt"), "v1.0.1-dev\n");
    env.git(&r, &["add", "app.txt"]);
    env.git(&r, &["commit", "-q", "--no-edit"]);
    c.done(Request::FlowFinish {
        kind: FlowKind::Hotfix,
        name: "1.0.1".into(),
        tag_message: None,
        delete_branch: false,
    });
    assert_eq!(branch(&env, &r), "develop");
    assert_eq!(env.git(&r, &["branch", "--list", "hotfix/1.0.1"]), "hotfix/1.0.1");
    assert_eq!(env.git(&r, &["show", "main:app.txt"]), "v1.0.1");

    // an existing git-flow setup is read when Ratatosk has none
    let g = repo_with(&env, "gitflow", &[("a.txt", "a\n")]);
    for (k, v) in [
        ("gitflow.branch.master", "main"),
        ("gitflow.branch.develop", "dev"),
        ("gitflow.prefix.feature", "feat-"),
    ] {
        env.git(&g, &["config", k, v]);
    }
    env.git(&g, &["branch", "dev"]);
    c.open(&g);
    let cfg = flow_config(&mut c).unwrap();
    assert_eq!((cfg.develop.as_str(), cfg.prefixes.feature.as_str(), cfg.source.as_str()), ("dev", "feat-", "gitflow"));
    c.done(Request::FlowStart {
        kind: FlowKind::Feature,
        name: "y".into(),
        base: None,
    });
    assert_eq!(branch(&env, &g), "feat-y");

    // a setup made before the rename (`strata.flow.*`) is still our own
    let old = repo_with(&env, "renamed", &[("a.txt", "a\n")]);
    for (k, v) in [
        ("strata.flow.branch.main", "main"),
        ("strata.flow.branch.develop", "dev"),
        ("strata.flow.prefix.feature", "f-"),
    ] {
        env.git(&old, &["config", k, v]);
    }
    c.open(&old);
    let cfg = flow_config(&mut c).unwrap();
    assert_eq!((cfg.develop.as_str(), cfg.prefixes.feature.as_str(), cfg.source.as_str()), ("dev", "f-", "ratatosk"));
}
