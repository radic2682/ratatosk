//! `Reflog`: where HEAD or a branch has been, so commits lost to `reset --hard`, a deleted
//! branch or a rebase can be found again.

use std::path::Path;

use ratatosk_protocol::{
    mark_lost, parse_reflog, reflog_ref, ErrorCode, ReflogEntry, RpcError, MAX_REFLOG,
    MAX_REFLOG_LOST, REFLOG_FORMAT,
};

use crate::git;

/// The newest `limit` entries of the reflog of `reference` (`None` = HEAD).
///
/// Which commits are still reachable takes one `git rev-list` over all entries at once
/// (`<entries> --not HEAD --branches --remotes --tags`): it walks only until the two sides
/// meet, and lists exactly the commits no ref holds, at most [`MAX_REFLOG_LOST`] bytes of them.
pub fn read(
    root: &Path,
    reference: Option<&str>,
    limit: u32,
) -> Result<Vec<ReflogEntry>, RpcError> {
    let full = reflog_ref(reference).ok_or_else(|| RpcError {
        code: ErrorCode::BadRequest,
        message: format!("invalid reference: {:?}", reference.unwrap_or_default()),
    })?;
    // no reflog (bare, logging off, unknown ref) or nothing to walk from (unborn): empty
    let commit = format!("{full}^{{commit}}");
    if !git::run(git::read_cmd(root).args(["reflog", "exists", &full]))?.ok()
        || !git::run(git::read_cmd(root).args(["rev-parse", "-q", "--verify", &commit]))?.ok()
    {
        return Ok(Vec::new());
    }
    let out = git::run_ok(
        git::read_cmd(root)
            .args([
                "log",
                "-g",
                "-z",
                "--no-show-signature",
                "--date=unix",
                REFLOG_FORMAT,
            ])
            .arg(format!("-n{}", limit.clamp(1, MAX_REFLOG)))
            .args([&full, "--"]),
        "log",
    )?;
    let mut entries = parse_reflog(&out.stdout, reference.unwrap_or("HEAD"));
    if !entries.is_empty() {
        let shas: String = entries.iter().map(|e| format!("{}\n", e.sha)).collect();
        let (lost, more) = git::run_capped_input(
            git::read_cmd(root).args([
                "rev-list",
                "--ignore-missing",
                "--stdin",
                "--not",
                "HEAD",
                "--branches",
                "--remotes",
                "--tags",
                "--",
            ]),
            Some(shas.as_bytes()),
            MAX_REFLOG_LOST,
        )?;
        if !more && !lost.ok() {
            return Err(git::git_failed("rev-list", &lost));
        }
        mark_lost(&mut entries, &lost.stdout);
    }
    Ok(entries)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn git(dir: &Path, args: &[&str]) {
        let ok = std::process::Command::new("git")
            .current_dir(dir)
            .args([
                "-c",
                "user.name=Ann",
                "-c",
                "user.email=ann@example.com",
                "-c",
                "commit.gpgsign=false",
                "-c",
                "core.logAllRefUpdates=true",
            ])
            .args(args)
            .output()
            .unwrap()
            .status
            .success();
        assert!(ok, "git {args:?}");
    }

    fn commit(dir: &Path, message: &str) {
        git(dir, &["commit", "-q", "--allow-empty", "-m", message]);
    }

    fn repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        git(dir.path(), &["init", "-q", "-b", "main"]);
        git(dir.path(), &["config", "core.logAllRefUpdates", "true"]);
        commit(dir.path(), "one");
        dir
    }

    #[test]
    fn reset_hard_leaves_the_orphan_unreachable() {
        let dir = repo();
        let p = dir.path();
        commit(p, "two: \"quoted\" $(x) \x1f 한글 %H");
        git(p, &["reset", "-q", "--hard", "HEAD~1"]);
        let e = read(p, None, 100).unwrap();
        assert_eq!(e.len(), 3);
        assert_eq!(
            (e[0].action.as_str(), e[0].message.as_str(), e[0].reachable),
            ("reset", "moving to HEAD~1", true)
        );
        assert_eq!(e[1].action, "commit");
        assert_eq!(e[1].message, "two: \"quoted\" $(x) \x1f 한글 %H");
        assert!(!e[1].reachable);
        assert!(e[2].reachable);
        assert_eq!(e[1].selector, "HEAD@{1}");
        assert!(e[1].date > 0);
        // a tag keeps the commit in the graph
        git(p, &["tag", "keep", &e[1].sha]);
        assert!(read(p, None, 100).unwrap()[1].reachable);
        assert_eq!(read(p, None, 2).unwrap().len(), 2);
    }

    #[test]
    fn branch_reflog_and_refs_without_one() {
        let dir = repo();
        let p = dir.path();
        git(p, &["switch", "-q", "-c", "topic"]);
        commit(p, "on topic");
        let e = read(p, Some("topic"), 100).unwrap();
        assert_eq!(e[0].selector, "topic@{0}");
        assert_eq!(e.last().unwrap().action, "branch");
        assert!(read(p, Some("nope"), 100).unwrap().is_empty());
        for bad in ["--all", "HEAD~1", "a..b"] {
            assert_eq!(
                read(p, Some(bad), 1).unwrap_err().code,
                ErrorCode::BadRequest
            );
        }
        std::fs::remove_dir_all(p.join(".git/logs")).unwrap();
        assert!(read(p, None, 100).unwrap().is_empty());
    }

    #[test]
    fn unborn_and_bare_repositories_are_empty() {
        let dir = tempfile::tempdir().unwrap();
        git(dir.path(), &["init", "-q", "--bare"]);
        assert!(read(dir.path(), None, 10).unwrap().is_empty());
    }
}
