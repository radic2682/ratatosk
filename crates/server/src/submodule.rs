//! Submodules: the list shown with the refs, and `submodule update` / `sync`.
//!
//! The list is built without `git submodule status` (which fails outright on
//! a gitlink missing from `.gitmodules`): names and URLs come from
//! `.gitmodules` and the local config, recorded commits from the index, the
//! checked-out commit from each submodule's own HEAD, and dirtiness from the
//! `S<c><m><u>` field of the superproject's porcelain v2 status.

use std::collections::HashMap;
use std::path::Path;

use ratatosk_protocol::{RpcError, Submodule, SubmoduleStatus};

use crate::diff::check_rel_path;
use crate::git;
use crate::ops::{summary, Stream};

/// Submodules listed at most (each costs a `rev-parse`).
pub const MAX_SUBMODULES: usize = 2000;

/// `S<c><m><u>` of a porcelain v2 record → the work-tree state it reports;
/// None for an ordinary file (`N...`).
pub fn porcelain_state(sub: &[u8]) -> Option<SubmoduleStatus> {
    if sub.len() != 4 || sub[0] != b'S' {
        return None;
    }
    Some(if sub[1] == b'C' {
        SubmoduleStatus::OutOfDate
    } else if sub[2] == b'M' || sub[3] == b'U' {
        SubmoduleStatus::Modified
    } else {
        SubmoduleStatus::Clean
    })
}

/// `git config -z --get-regexp` records ("key\nvalue\0") → (key, value).
fn config_records(data: &[u8]) -> Vec<(String, String)> {
    data.split(|&b| b == 0)
        .filter(|r| !r.is_empty())
        .map(|r| {
            let r = String::from_utf8_lossy(r);
            match r.split_once('\n') {
                Some((k, v)) => (k.to_string(), v.to_string()),
                None => (r.to_string(), String::new()),
            }
        })
        .collect()
}

/// "submodule.<name>.<key>" → (name, key); names may contain dots.
fn split_key(k: &str) -> Option<(&str, &str)> {
    let rest = k.strip_prefix("submodule.")?;
    let dot = rest.rfind('.')?;
    Some((&rest[..dot], &rest[dot + 1..]))
}

/// (name, path, url) from `.gitmodules`, in file order.
fn gitmodules(root: &Path) -> Vec<(String, String, Option<String>)> {
    if !root.join(".gitmodules").is_file() {
        return Vec::new();
    }
    let Ok(out) = git::run(git::read_cmd(root).args([
        "config",
        "-f",
        ".gitmodules",
        "-z",
        "--get-regexp",
        r"^submodule\..*\.(path|url)$",
    ])) else {
        return Vec::new();
    };
    let mut order: Vec<String> = Vec::new();
    let mut paths: HashMap<String, String> = HashMap::new();
    let mut urls: HashMap<String, String> = HashMap::new();
    for (k, v) in config_records(&out.stdout) {
        let Some((name, key)) = split_key(&k) else {
            continue;
        };
        if !order.iter().any(|n| n == name) {
            order.push(name.to_string());
        }
        match key {
            "path" => paths.insert(name.to_string(), v),
            _ => urls.insert(name.to_string(), v),
        };
    }
    order
        .into_iter()
        .filter_map(|n| {
            let p = paths.get(&n)?.trim_end_matches('/').to_string();
            let u = urls.get(&n).cloned();
            Some((n, p, u))
        })
        .collect()
}

/// `submodule.<name>.url` from the repository's own config (set by init/sync).
fn local_urls(root: &Path) -> HashMap<String, String> {
    let Ok(out) = git::run(git::read_cmd(root).args([
        "config",
        "--local",
        "-z",
        "--get-regexp",
        r"^submodule\..*\.url$",
    ])) else {
        return HashMap::new();
    };
    config_records(&out.stdout)
        .into_iter()
        .filter_map(|(k, v)| Some((split_key(&k)?.0.to_string(), v)))
        .collect()
}

/// Gitlinks (mode 160000) in the index for `paths`: path → stage-0 commit
/// (None when only conflict stages exist).
fn gitlinks(root: &Path, paths: &[String]) -> HashMap<String, Option<String>> {
    let mut map = HashMap::new();
    let Ok(out) = git::run(
        git::read_cmd(root)
            .args(["ls-files", "--stage", "-z", "--"])
            .args(git::lits(paths)),
    ) else {
        return map;
    };
    for rec in out.stdout.split(|&b| b == 0).filter(|r| !r.is_empty()) {
        // "<mode> <sha> <stage>\t<path>"
        let rec = String::from_utf8_lossy(rec);
        let Some((meta, path)) = rec.split_once('\t') else {
            continue;
        };
        let f: Vec<&str> = meta.split(' ').collect();
        if f.len() != 3 || f[0] != "160000" {
            continue;
        }
        let slot = map.entry(path.to_string()).or_insert(None);
        if f[2] == "0" {
            *slot = Some(f[1].to_string());
        }
    }
    map
}

/// Work-tree states of `paths` from the superproject's porcelain status.
fn dirty_states(root: &Path, paths: &[String]) -> HashMap<String, SubmoduleStatus> {
    let mut map = HashMap::new();
    let Ok(out) = git::run(
        git::read_cmd(root)
            .args([
                "status",
                "--porcelain=v2",
                "-z",
                "--ignore-submodules=none",
                "--untracked-files=no",
                "--",
            ])
            .args(git::lits(paths)),
    ) else {
        return map;
    };
    let mut recs = out.stdout.split(|&b| b == 0);
    while let Some(rec) = recs.next() {
        let n = match rec.first() {
            Some(b'1') => 8,
            Some(b'2') => 9,
            Some(b'u') => 10,
            _ => continue,
        };
        let parts: Vec<&[u8]> = rec.splitn(n + 1, |&b| b == b' ').collect();
        if parts.len() == n + 1 {
            if let Some(s) = porcelain_state(parts[2]) {
                map.insert(String::from_utf8_lossy(parts[n]).into_owned(), s);
            }
        }
        if rec.first() == Some(&b'2') {
            let _orig = recs.next();
        }
    }
    map
}

fn head_of(dir: &Path) -> Option<String> {
    if !dir.join(".git").exists() {
        return None;
    }
    let out = git::run(git::read_cmd(dir).args(["rev-parse", "--verify", "-q", "HEAD"])).ok()?;
    let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (out.ok() && !s.is_empty()).then_some(s)
}

/// The top-level submodules of the work tree at `root` (empty for a bare
/// repository or one without `.gitmodules`).
pub fn list(root: &Path, bare: bool) -> Vec<Submodule> {
    if bare {
        return Vec::new();
    }
    let mut mods = gitmodules(root);
    mods.retain(|(_, p, _)| check_rel_path(p).is_ok());
    mods.truncate(MAX_SUBMODULES);
    if mods.is_empty() {
        return Vec::new();
    }
    let paths: Vec<String> = mods.iter().map(|(_, p, _)| p.clone()).collect();
    let links = gitlinks(root, &paths);
    let dirty = dirty_states(root, &paths);
    let local = local_urls(root);
    let mut out = Vec::new();
    for (name, path, url) in mods {
        // a .gitmodules entry without a gitlink is stale; skip it
        let Some(recorded) = links.get(&path).cloned() else {
            continue;
        };
        let head = head_of(&root.join(&path));
        let status = match &head {
            None => SubmoduleStatus::Uninitialized,
            Some(h) if recorded.as_deref() != Some(h.as_str()) => SubmoduleStatus::OutOfDate,
            Some(_) => match dirty.get(&path) {
                Some(SubmoduleStatus::Modified) => SubmoduleStatus::Modified,
                _ => SubmoduleStatus::Clean,
            },
        };
        out.push(Submodule {
            url: local.get(&name).cloned().or(url),
            name,
            path,
            recorded_sha: recorded,
            head_sha: head,
            status,
        });
    }
    out
}

fn check_paths(paths: &[String]) -> Result<(), RpcError> {
    paths.iter().try_for_each(|p| check_rel_path(p))
}

/// `git submodule update`.
pub fn update(
    root: &Path,
    paths: &[String],
    init: bool,
    recursive: bool,
    stream: Stream,
) -> Result<Option<String>, RpcError> {
    check_paths(paths)?;
    let mut c = git::cmd(root);
    c.args(["submodule", "update", "--progress"]);
    if init {
        c.arg("--init");
    }
    if recursive {
        c.arg("--recursive");
    }
    // plain paths: the submodule helper matches them itself
    c.arg("--").args(paths);
    let out = stream(&mut c)?.into_result("submodule update")?;
    Ok(summary(&out))
}

/// `git submodule sync`.
pub fn sync(root: &Path, paths: &[String], recursive: bool) -> Result<Option<String>, RpcError> {
    check_paths(paths)?;
    let mut c = git::cmd(root);
    c.args(["submodule", "sync"]);
    if recursive {
        c.arg("--recursive");
    }
    c.arg("--").args(paths);
    let out = git::run_ok(&mut c, "submodule sync")?;
    Ok(summary(&out))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn porcelain_submodule_field() {
        assert_eq!(porcelain_state(b"N..."), None);
        assert_eq!(porcelain_state(b"S..."), Some(SubmoduleStatus::Clean));
        assert_eq!(porcelain_state(b"SC.."), Some(SubmoduleStatus::OutOfDate));
        assert_eq!(porcelain_state(b"SCMU"), Some(SubmoduleStatus::OutOfDate));
        assert_eq!(porcelain_state(b"S.M."), Some(SubmoduleStatus::Modified));
        assert_eq!(porcelain_state(b"S..U"), Some(SubmoduleStatus::Modified));
    }

    #[test]
    fn config_keys_with_dotted_names() {
        let recs =
            config_records(b"submodule.lib.v2.path\nlibs/v2\0submodule.lib.v2.url\n../v2.git\0");
        assert_eq!(recs[0], ("submodule.lib.v2.path".into(), "libs/v2".into()));
        assert_eq!(split_key(&recs[0].0), Some(("lib.v2", "path")));
        assert_eq!(split_key(&recs[1].0), Some(("lib.v2", "url")));
        assert_eq!(split_key("core.bare"), None);
    }
}
