//! Write operations beyond staging: history edits, conflicts, tags, remotes,
//! ignore rules, and the repo-less ones (scan, clone, init).

use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Command;

use ratatosk_protocol::{ConflictSide, ErrorCode, MergeMode, OperationAction, ResetMode, RpcError};

use crate::diff::{check_rel_path, check_rev};
use crate::git::{self, Output};
use crate::{fsops, status};

/// Runs a git command that streams progress (provided by the server).
pub type Stream<'a> = &'a dyn Fn(&mut Command) -> Result<Output, RpcError>;

fn bad(message: impl Into<String>) -> RpcError {
    RpcError {
        code: ErrorCode::BadRequest,
        message: message.into(),
    }
}

/// Last meaningful line of git's output, for the `Done` summary.
pub fn summary(out: &Output) -> Option<String> {
    let pick = |b: &[u8]| {
        String::from_utf8_lossy(b)
            .lines()
            .map(str::trim)
            .rfind(|l| !l.is_empty())
            .map(str::to_string)
    };
    pick(&out.stdout).or_else(|| pick(&out.stderr))
}

/// A failed merge-like command: `Conflict` when git stopped on conflicts
/// (also when continuing while files are still unmerged).
pub fn conflict_or_failure(what: &str, out: &Output, git_dir: &Path) -> RpcError {
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    let text = format!("{stdout}\n{stderr}");
    let lower = text.to_lowercase();
    let conflict = text.contains("CONFLICT")
        || text.contains("Automatic merge failed")
        || text.contains("could not apply")
        || lower.contains("unmerged files")
        || lower.contains("needs merge")
        || lower.contains("fix conflicts")
        || (status::operation(git_dir).is_some() && lower.contains("conflict"));
    if conflict {
        return RpcError {
            code: ErrorCode::Conflict,
            message: format!("git {what} stopped on conflicts\n{}", text.trim()),
        };
    }
    git::git_failed(what, out)
}

/// A URL for clone/remote commands: never an option, no control characters.
pub fn check_url(url: &str) -> Result<(), RpcError> {
    if url.trim().is_empty() || url.starts_with('-') || url.chars().any(char::is_control) {
        return Err(bad(format!("invalid URL: {url:?}")));
    }
    Ok(())
}

fn is_merge(root: &Path, sha: &str) -> Result<bool, RpcError> {
    let out = git::run_ok(
        git::read_cmd(root).args(["rev-list", "--parents", "-n1", sha, "--"]),
        "rev-list",
    )?;
    Ok(String::from_utf8_lossy(&out.stdout)
        .split_whitespace()
        .count()
        > 2)
}

/// Cherry-pick (`revert == false`) or revert one commit.
pub fn pick(
    root: &Path,
    git_dir: &Path,
    sha: &str,
    revert: bool,
    stream: Stream,
) -> Result<Option<String>, RpcError> {
    check_rev("commit", sha)?;
    let what = if revert { "revert" } else { "cherry-pick" };
    let mut c = git::cmd(root);
    c.arg(what);
    if revert {
        c.arg("--no-edit");
    }
    // a merge commit is applied relative to its first parent
    if is_merge(root, sha)? {
        c.args(["-m", "1"]);
    }
    c.arg(sha);
    let out = stream(&mut c)?;
    if !out.ok() {
        return Err(conflict_or_failure(what, &out, git_dir));
    }
    Ok(summary(&out))
}

pub fn reset(root: &Path, target: &str, mode: ResetMode) -> Result<Option<String>, RpcError> {
    check_rev("target", target)?;
    let flag = match mode {
        ResetMode::Soft => "--soft",
        ResetMode::Mixed => "--mixed",
        ResetMode::Hard => "--hard",
    };
    let out = git::run(git::cmd(root).args(["reset", "-q", flag, target, "--"]))?;
    // mixed reset exits 1 when it leaves unstaged changes behind
    if !out.ok() && !(mode == ResetMode::Mixed && out.status.code() == Some(1)) {
        return Err(git::git_failed("reset", &out));
    }
    Ok(summary(&out))
}

pub fn merge(
    root: &Path,
    git_dir: &Path,
    branch: &str,
    mode: MergeMode,
    stream: Stream,
) -> Result<Option<String>, RpcError> {
    check_rev("branch", branch)?;
    let mut c = git::cmd(root);
    c.args(["merge", "--progress", "--no-edit"]);
    match mode {
        MergeMode::Default => {}
        MergeMode::NoFf => {
            c.arg("--no-ff");
        }
        MergeMode::FfOnly => {
            c.arg("--ff-only");
        }
        // the flag, not `merge.ff`, decides: a configured `ff=false` refuses to squash
        MergeMode::Squash => {
            c.args(["--ff", "--squash"]);
        }
    }
    c.arg(branch);
    let out = stream(&mut c)?;
    if !out.ok() {
        return Err(conflict_or_failure("merge", &out, git_dir));
    }
    Ok(summary(&out))
}

pub fn rebase(
    root: &Path,
    git_dir: &Path,
    onto: &str,
    stream: Stream,
) -> Result<Option<String>, RpcError> {
    check_rev("branch", onto)?;
    let out = stream(git::cmd(root).args(["-c", "core.editor=true", "rebase", onto]))?;
    if !out.ok() {
        return Err(conflict_or_failure("rebase", &out, git_dir));
    }
    Ok(summary(&out))
}

/// Abort, continue or skip whatever is in progress.
pub fn operation(
    root: &Path,
    git_dir: &Path,
    action: OperationAction,
) -> Result<Option<String>, RpcError> {
    // a squash is not an operation to git: taking it back is a reset of what it staged
    if action == OperationAction::Abort && status::squash_pending(git_dir) {
        let out = git::run_ok(git::cmd(root).args(["reset", "--merge", "-q"]), "reset")?;
        return Ok(summary(&out));
    }
    let op = status::operation(git_dir).ok_or_else(|| {
        bad("nothing in progress: no merge, rebase, cherry-pick or revert to finish")
    })?;
    let verb = match action {
        OperationAction::Abort => "--abort",
        OperationAction::Continue => "--continue",
        OperationAction::Skip => "--skip",
    };
    let mut c = git::cmd(root);
    // continuing must never wait for an editor nobody can see
    c.args(["-c", "core.editor=true"]);
    match (op.as_str(), action) {
        ("merge", OperationAction::Abort) => c.args(["merge", "--abort"]),
        // without an editor git would keep the "# Conflicts:" lines it prepared
        ("merge", OperationAction::Continue) => c.args(["commit", "--no-edit", "--cleanup=strip"]),
        ("merge", OperationAction::Skip) => {
            return Err(bad("a merge cannot be skipped; abort or continue it"))
        }
        ("rebase" | "cherry-pick" | "revert" | "am", _) => c.args([op.as_str(), verb]),
        ("bisect", OperationAction::Abort) => c.args(["bisect", "reset"]),
        _ => return Err(bad(format!("cannot {} a {op} from here", &verb[2..]))),
    };
    let out = git::run(&mut c)?;
    if !out.ok() {
        return Err(conflict_or_failure(&op, &out, git_dir));
    }
    Ok(summary(&out))
}

/// Takes one side of a conflicted file and stages the result. When that
/// side deleted the file, the resolution is the deletion.
pub fn resolve_conflict(
    root: &Path,
    path: &str,
    side: ConflictSide,
) -> Result<Option<String>, RpcError> {
    check_rel_path(path)?;
    let out = git::run_ok(
        git::read_cmd(root)
            .args(["ls-files", "-u", "-z", "--"])
            .arg(git::lit(path)),
        "ls-files",
    )?;
    // "<mode> <sha> <stage>\t<path>"
    let stages: HashSet<u8> = out
        .stdout
        .split(|&b| b == 0)
        .filter_map(|rec| {
            let tab = rec.iter().position(|&b| b == b'\t')?;
            rec[..tab]
                .split(|&b| b == b' ')
                .nth(2)
                .and_then(|s| s.first().copied())
        })
        .collect();
    if stages.is_empty() {
        return Err(bad(format!("{path} has no conflict")));
    }
    let (want, flag) = match side {
        ConflictSide::Ours => (b'2', "--ours"),
        ConflictSide::Theirs => (b'3', "--theirs"),
    };
    if stages.contains(&want) {
        git::run_ok(
            git::cmd(root)
                .args(["checkout", flag, "--"])
                .arg(git::lit(path)),
            "checkout",
        )?;
        git::run_ok(
            git::cmd(root).args(["add", "--"]).arg(git::lit(path)),
            "add",
        )?;
        Ok(Some(format!("{path}: took {}", &flag[2..])))
    } else {
        git::run_ok(
            git::cmd(root).args(["rm", "-q", "--"]).arg(git::lit(path)),
            "rm",
        )?;
        Ok(Some(format!(
            "{path}: deleted ({} side removed it)",
            &flag[2..]
        )))
    }
}

fn config_get(root: &Path, key: &str) -> Option<String> {
    let out = git::run(git::read_cmd(root).args(["config", "--get", key])).ok()?;
    out.ok()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
}

pub fn remote_names(root: &Path) -> Vec<String> {
    git::run(git::read_cmd(root).arg("remote"))
        .ok()
        .filter(|o| o.ok())
        .map(|o| {
            String::from_utf8_lossy(&o.stdout)
                .lines()
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// The remote a push goes to: configured push remote, the branch's remote,
/// else `origin`, else the only remote.
pub fn default_remote(root: &Path, branch: Option<&str>) -> Result<String, RpcError> {
    let configured = branch
        .and_then(|b| config_get(root, &format!("branch.{b}.pushRemote")))
        .or_else(|| config_get(root, "remote.pushDefault"))
        .or_else(|| branch.and_then(|b| config_get(root, &format!("branch.{b}.remote"))));
    if let Some(r) = configured.filter(|r| r != ".") {
        return Ok(r);
    }
    let names = remote_names(root);
    if names.iter().any(|n| n == "origin") {
        return Ok("origin".into());
    }
    match names.as_slice() {
        [only] => Ok(only.clone()),
        [] => Err(bad("this repository has no remote")),
        _ => Err(bad(
            "several remotes are configured and none is set for this branch; choose one",
        )),
    }
}

/// Where pushing local branch `branch` goes: (remote, refspec). The remote is
/// the branch's push/upstream remote (else origin, else the only one); the
/// destination is its upstream branch on that remote, else the same name.
pub fn push_target(root: &Path, branch: &str) -> Result<(String, String), RpcError> {
    check_rev("branch", branch)?;
    let local = format!("refs/heads/{branch}");
    let exists = git::run(git::read_cmd(root).args(["rev-parse", "--verify", "-q", &local]))?.ok();
    if !exists {
        return Err(RpcError {
            code: ErrorCode::NotFound,
            message: format!("no local branch {branch}"),
        });
    }
    let remote = default_remote(root, Some(branch))?;
    let upstream_remote = config_get(root, &format!("branch.{branch}.remote"));
    let dest = config_get(root, &format!("branch.{branch}.merge"))
        .filter(|m| {
            m.starts_with("refs/heads/") && upstream_remote.as_deref() == Some(remote.as_str())
        })
        .unwrap_or_else(|| local.clone());
    Ok((remote, format!("{local}:{dest}")))
}

/// `git push <remote> --delete refs/heads/<name>` (the full ref, so a tag of
/// the same name is never touched).
pub fn delete_remote_branch(
    root: &Path,
    remote: &str,
    name: &str,
    stream: Stream,
) -> Result<Option<String>, RpcError> {
    check_rev("remote", remote)?;
    check_rev("branch name", name)?;
    let out = stream(git::cmd(root).args([
        "push",
        "--progress",
        remote,
        "--delete",
        &format!("refs/heads/{name}"),
    ]))?
    .into_result("push")?;
    Ok(summary(&out))
}

pub fn create_tag(
    root: &Path,
    name: &str,
    target: &str,
    message: Option<&str>,
) -> Result<Option<String>, RpcError> {
    check_rev("tag name", name)?;
    check_rev("target", target)?;
    match message.filter(|m| !m.trim().is_empty()) {
        Some(m) => {
            let mut c = git::cmd(root);
            // lines starting with # are part of the message
            c.args(["tag", "-a", "--cleanup=whitespace", "-F", "-", name, target]);
            git::run_with_input(&mut c, Some(m.as_bytes()))?.into_result("tag")?;
        }
        None => {
            git::run_ok(git::cmd(root).args(["tag", name, target]), "tag")?;
        }
    }
    Ok(None)
}

pub fn delete_tag(root: &Path, name: &str) -> Result<Option<String>, RpcError> {
    check_rev("tag name", name)?;
    let out = git::run_ok(git::cmd(root).args(["tag", "-d", name]), "tag")?;
    Ok(summary(&out))
}

pub fn push_tag(
    root: &Path,
    name: &str,
    remote: Option<&str>,
    delete: bool,
    head: Option<&str>,
    stream: Stream,
) -> Result<Option<String>, RpcError> {
    check_rev("tag name", name)?;
    let remote = match remote {
        Some(r) => {
            check_rev("remote", r)?;
            r.to_string()
        }
        None => default_remote(root, head)?,
    };
    let refspec = if delete {
        format!(":refs/tags/{name}")
    } else {
        format!("refs/tags/{name}")
    };
    let out = stream(git::cmd(root).args(["push", "--progress", &remote, &refspec]))?
        .into_result("push")?;
    Ok(summary(&out))
}

pub fn add_remote(root: &Path, name: &str, url: &str) -> Result<Option<String>, RpcError> {
    check_rev("remote name", name)?;
    check_url(url)?;
    git::run_ok(
        git::cmd(root).args(["remote", "add", name, url]),
        "remote add",
    )?;
    Ok(None)
}

pub fn remove_remote(root: &Path, name: &str) -> Result<Option<String>, RpcError> {
    check_rev("remote name", name)?;
    git::run_ok(
        git::cmd(root).args(["remote", "remove", name]),
        "remote remove",
    )?;
    Ok(None)
}

pub fn rename_remote(root: &Path, from: &str, to: &str) -> Result<Option<String>, RpcError> {
    check_rev("remote name", from)?;
    check_rev("remote name", to)?;
    git::run_ok(
        git::cmd(root).args(["remote", "rename", from, to]),
        "remote rename",
    )?;
    Ok(None)
}

pub fn set_remote_url(root: &Path, name: &str, url: &str) -> Result<Option<String>, RpcError> {
    check_rev("remote name", name)?;
    check_url(url)?;
    git::run_ok(
        git::cmd(root).args(["remote", "set-url", name, url]),
        "remote set-url",
    )?;
    Ok(None)
}

/// Appends a pattern to the work tree's top-level .gitignore (once).
pub fn ignore(root: &Path, pattern: &str) -> Result<Option<String>, RpcError> {
    if pattern.trim().is_empty() || pattern.contains(['\n', '\r', '\0']) {
        return Err(bad(format!("invalid ignore pattern: {pattern:?}")));
    }
    let file = root.join(".gitignore");
    let existing = match std::fs::read(&file) {
        Ok(d) => d,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(e) => return Err(git::internal(format!("cannot read .gitignore\n{e}"))),
    };
    if existing
        .split(|&b| b == b'\n')
        .any(|l| l.strip_suffix(b"\r").unwrap_or(l) == pattern.as_bytes())
    {
        return Ok(Some(format!("{pattern} is already ignored")));
    }
    let mut add = Vec::new();
    if !existing.is_empty() && !existing.ends_with(b"\n") {
        add.push(b'\n');
    }
    add.extend_from_slice(pattern.as_bytes());
    add.push(b'\n');
    use std::io::Write;
    std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&file)
        .and_then(|mut f| f.write_all(&add))
        .map_err(|e| git::internal(format!("cannot write .gitignore\n{e}")))?;
    Ok(None)
}

/// Repositories found by `scan_repos` at most.
pub const MAX_SCAN_RESULTS: usize = 500;
/// Directories looked at by `scan_repos` at most, so a huge tree stays quick.
const MAX_SCAN_DIRS: usize = 50_000;

/// Git repositories under `path`, breadth first, at most `depth` (≤ 4)
/// levels down. Hidden directories, node_modules and target are skipped;
/// repositories are not searched further.
pub fn scan_repos(path: &str, depth: u32) -> Result<Vec<String>, RpcError> {
    let top = fsops::expand(path)?;
    let top = fsops::canonical(&top).map_err(|e| RpcError {
        code: ErrorCode::NotFound,
        message: format!("cannot open directory\n{}: {e}", top.display()),
    })?;
    let depth = depth.min(4);
    let mut found = Vec::new();
    let mut queue: VecDeque<(PathBuf, u32)> = VecDeque::from([(top, 0)]);
    let mut seen = 0usize;
    while let Some((dir, d)) = queue.pop_front() {
        seen += 1;
        if seen > MAX_SCAN_DIRS || found.len() >= MAX_SCAN_RESULTS {
            break;
        }
        if fsops::is_repo(&dir) {
            found.push(fsops::display(&dir));
            continue;
        }
        if d >= depth {
            continue;
        }
        let Ok(rd) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut subdirs: Vec<PathBuf> = rd
            .flatten()
            .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
            .filter(|e| {
                let n = e.file_name();
                let n = n.to_string_lossy();
                !(n.starts_with('.') || n == "node_modules" || n == "target")
            })
            .map(|e| e.path())
            .collect();
        subdirs.sort();
        queue.extend(subdirs.into_iter().map(|p| (p, d + 1)));
    }
    Ok(found)
}

/// Where clone/init put a repository: `~` expanded, relative to home.
fn target_dir(dir: &str) -> Result<PathBuf, RpcError> {
    let p = fsops::expand(dir)?;
    if p.as_os_str().to_string_lossy().starts_with('-') {
        return Err(bad(format!("invalid directory: {dir:?}")));
    }
    Ok(if p.is_absolute() {
        p
    } else {
        fsops::home_dir().unwrap_or_default().join(p)
    })
}

pub fn clone(url: &str, dir: &str, stream: Stream) -> Result<Option<String>, RpcError> {
    check_url(url)?;
    let target = target_dir(dir)?;
    if target.exists() {
        return Err(bad(format!("{} already exists", target.display())));
    }
    let cwd = fsops::home_dir()
        .filter(|h| h.is_dir())
        .unwrap_or_else(|| PathBuf::from("/"));
    let out = stream(
        git::cmd(&cwd)
            .args(["clone", "--progress", "--"])
            .arg(url)
            .arg(&target),
    )?
    .into_result("clone")?;
    let _ = out;
    Ok(Some(fsops::display(&target)))
}

pub fn init(path: &str) -> Result<Option<String>, RpcError> {
    let target = target_dir(path)?;
    let cwd = fsops::home_dir()
        .filter(|h| h.is_dir())
        .unwrap_or_else(|| PathBuf::from("/"));
    git::run_ok(
        git::cmd(&cwd).args(["init", "-q", "--"]).arg(&target),
        "init",
    )?;
    Ok(Some(fsops::display(&target)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_checks() {
        assert!(check_url("https://example.com/r.git").is_ok());
        assert!(check_url("git@example.com:r.git").is_ok());
        assert!(check_url("--upload-pack=evil").is_err());
        assert!(check_url("").is_err());
        assert!(check_url("a\nb").is_err());
    }

    #[test]
    fn ignore_appends_once_with_newline_guard() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(".gitignore"), "a.log").unwrap();
        ignore(dir.path(), "build/").unwrap();
        assert_eq!(
            std::fs::read_to_string(dir.path().join(".gitignore")).unwrap(),
            "a.log\nbuild/\n"
        );
        assert!(ignore(dir.path(), "build/")
            .unwrap()
            .unwrap()
            .contains("already"));
        assert_eq!(
            std::fs::read_to_string(dir.path().join(".gitignore")).unwrap(),
            "a.log\nbuild/\n"
        );
        assert!(ignore(dir.path(), "x\ny").is_err());
        assert!(ignore(dir.path(), "  ").is_err());
        let fresh = tempfile::tempdir().unwrap();
        ignore(fresh.path(), "*.o").unwrap();
        assert_eq!(
            std::fs::read_to_string(fresh.path().join(".gitignore")).unwrap(),
            "*.o\n"
        );
    }

    #[test]
    fn scan_finds_repos_and_skips_noise() {
        let dir = tempfile::tempdir().unwrap();
        let r = dir.path();
        for d in [
            "a/.git",
            "b/c/.git",
            "b/c/inner/.git",
            "node_modules/x/.git",
            ".hidden/y/.git",
            "target/z/.git",
            "deep/1/2/3/4/5/.git",
        ] {
            std::fs::create_dir_all(r.join(d)).unwrap();
        }
        let found = scan_repos(&fsops::display(r), 4).unwrap();
        let names: Vec<String> = found
            .iter()
            .map(|p| {
                Path::new(p)
                    .strip_prefix(fsops::canonical(r).unwrap())
                    .unwrap()
                    .to_string_lossy()
                    .replace('\\', "/")
            })
            .collect();
        assert_eq!(names, vec!["a", "b/c"]);
        let shallow = scan_repos(&fsops::display(r), 1).unwrap();
        assert_eq!(shallow.len(), 1);
    }
}
