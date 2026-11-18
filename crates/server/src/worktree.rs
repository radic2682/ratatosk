//! `git worktree`: list, add, remove, prune. Opening one is a plain `OpenRepo`.

use std::path::{Path, PathBuf};

use ratatosk_protocol::{ErrorCode, RpcError, Worktree};

use crate::diff::check_rev;
use crate::fsops;
use crate::git;
use crate::ops::{summary, Stream};

fn bad(message: impl Into<String>) -> RpcError {
    RpcError {
        code: ErrorCode::BadRequest,
        message: message.into(),
    }
}

/// `git worktree list --porcelain` output (NUL-separated with `-z`, else
/// newline-separated; an empty field ends a record).
pub fn parse(data: &[u8], nul: bool) -> Vec<Worktree> {
    let sep = if nul { 0 } else { b'\n' };
    let mut out = Vec::new();
    let mut cur: Option<Worktree> = None;
    for field in data.split(|&b| b == sep) {
        let field = String::from_utf8_lossy(field);
        let field = field.trim_end_matches('\r');
        if field.is_empty() {
            out.extend(cur.take());
            continue;
        }
        let (key, val) = match field.split_once(' ') {
            Some((k, v)) => (k, Some(v)),
            None => (field, None),
        };
        if key == "worktree" {
            out.extend(cur.take());
            cur = Some(Worktree {
                path: val.unwrap_or_default().to_string(),
                branch: None,
                head: None,
                detached: false,
                bare: false,
                locked: false,
                lock_reason: None,
                prunable: false,
                is_main: out.is_empty(),
                is_current: false,
            });
            continue;
        }
        let Some(w) = cur.as_mut() else { continue };
        match key {
            "HEAD" => {
                w.head = val
                    .filter(|v| !v.bytes().all(|b| b == b'0'))
                    .map(str::to_string)
            }
            "branch" => {
                w.branch = val.map(|v| v.strip_prefix("refs/heads/").unwrap_or(v).to_string())
            }
            "detached" => w.detached = true,
            "bare" => w.bare = true,
            "locked" => {
                w.locked = true;
                w.lock_reason = val.filter(|v| !v.is_empty()).map(str::to_string);
            }
            "prunable" => w.prunable = true,
            _ => {}
        }
    }
    out.extend(cur);
    out
}

/// git prints paths with forward slashes on Windows; the app and the picker use native ones.
fn native(p: &str) -> String {
    if cfg!(windows) {
        p.replace('/', "\\")
    } else {
        p.to_string()
    }
}

fn same_path(a: &Path, b: &Path) -> bool {
    match (fsops::canonical(a), fsops::canonical(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}

/// The worktrees of the repository open at `root` (`current` = its work
/// tree root, None when bare).
pub fn list(root: &Path, current: Option<&Path>) -> Result<Vec<Worktree>, RpcError> {
    let nul = git::version() >= (2, 36);
    let mut c = git::read_cmd(root);
    c.args(["worktree", "list", "--porcelain"]);
    if nul {
        c.arg("-z");
    }
    let out = git::run_ok(&mut c, "worktree list")?;
    let mut list = parse(&out.stdout, nul);
    for w in &mut list {
        w.path = native(&w.path);
        w.is_current = match current {
            Some(cur) => !w.bare && same_path(Path::new(&w.path), cur),
            None => w.bare,
        };
    }
    Ok(list)
}

/// `path` as given: `~` expanded, relative ones against `root`.
fn resolve(root: &Path, path: &str) -> Result<PathBuf, RpcError> {
    if path.contains('\0') {
        return Err(bad("invalid path"));
    }
    let p = fsops::expand(path)?;
    Ok(if p.is_absolute() { p } else { root.join(p) })
}

pub fn add(
    root: &Path,
    path: &str,
    branch: Option<&str>,
    new_branch: bool,
    start: Option<&str>,
    stream: Stream,
) -> Result<Option<String>, RpcError> {
    let target = resolve(root, path)?;
    if let Some(b) = branch {
        check_rev("branch", b)?;
    }
    if let Some(s) = start {
        check_rev("start point", s)?;
    }
    let mut c = git::cmd(root);
    c.args(["worktree", "add"]);
    match (new_branch, branch) {
        (true, Some(b)) => {
            c.args(["-b", b]).arg(&target);
            if let Some(s) = start {
                c.arg(s);
            }
        }
        (true, None) => return Err(bad("a new branch needs a name")),
        (false, Some(b)) => {
            if start.is_some() {
                return Err(bad(
                    "start only goes with a new branch or a detached worktree",
                ));
            }
            c.arg(&target).arg(b);
        }
        (false, None) => {
            c.arg("--detach").arg(&target);
            if let Some(s) = start {
                c.arg(s);
            }
        }
    }
    let out = stream(&mut c)?.into_result("worktree add")?;
    Ok(summary(&out))
}

pub fn remove(
    root: &Path,
    current: Option<&Path>,
    path: &str,
    force: bool,
) -> Result<Option<String>, RpcError> {
    let target = resolve(root, path)?;
    if current.is_some_and(|cur| same_path(&target, cur)) {
        return Err(bad(
            "this worktree is the one open; open another one to remove it",
        ));
    }
    let mut c = git::cmd(root);
    c.args(["worktree", "remove"]);
    if force {
        // A locked worktree needs the flag twice; the user asked to force.
        c.args(["--force", "--force"]);
    }
    c.arg(&target);
    let out = git::run_ok(&mut c, "worktree remove")?;
    Ok(summary(&out))
}

pub fn prune(root: &Path) -> Result<Option<String>, RpcError> {
    let out = git::run_ok(
        git::cmd(root).args(["worktree", "prune", "-v"]),
        "worktree prune",
    )?;
    Ok(summary(&out))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_porcelain_list() {
        let data = b"worktree /srv/main repo\0HEAD 1111111111111111111111111111111111111111\0branch refs/heads/main\0\0worktree /srv/wt\0HEAD 2222222222222222222222222222222222222222\0detached\0locked moving disks\0\0worktree /srv/gone\0HEAD 3333333333333333333333333333333333333333\0branch refs/heads/feature/x\0prunable gitdir file points to non-existent location\0\0";
        let w = parse(data, true);
        assert_eq!(w.len(), 3);
        assert_eq!(w[0].path, "/srv/main repo");
        assert_eq!(w[0].branch.as_deref(), Some("main"));
        assert!(w[0].is_main && !w[1].is_main);
        assert!(w[1].detached && w[1].locked && w[1].branch.is_none());
        assert_eq!(w[1].lock_reason.as_deref(), Some("moving disks"));
        assert!(w[2].prunable);
        assert_eq!(w[2].branch.as_deref(), Some("feature/x"));
        // newline form, bare main entry, no trailing blank line
        let w = parse(
            b"worktree /srv/r.git\nbare\n\nworktree /srv/a\nHEAD 0000000000000000000000000000000000000000\nbranch refs/heads/new\nlocked",
            false,
        );
        assert_eq!(w.len(), 2);
        assert!(w[0].bare && w[0].is_main);
        assert_eq!(w[1].head, None, "unborn branch");
        assert!(w[1].locked && w[1].lock_reason.is_none());
    }
}
