//! Git LFS, with or without git-lfs on the server.
//!
//! Without git-lfs everything still works: which files are LFS files comes
//! from `git check-attr` (plain git), pointer files are recognised by their
//! text, and a pointer's content is read straight from the local LFS object
//! store when it is there. git-lfs is only needed to download a missing
//! object (`git lfs smudge`) and for locks.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;

use ratatosk_protocol::{ErrorCode, FileChange, Hunk, LfsBlob, LfsInfo, LfsLockInfo, RpcError};

use crate::diff::check_rel_path;
use crate::git;
use crate::ops::summary;

/// Pointer files are small; anything bigger is real content.
pub const MAX_POINTER: usize = 1024;

/// `git lfs version` runs (checked once per server process).
pub fn installed() -> bool {
    static ON: OnceLock<bool> = OnceLock::new();
    *ON.get_or_init(|| {
        let mut c = Command::new("git");
        git::no_window(&mut c);
        c.args(["lfs", "version"])
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    })
}

fn has_lfs_filter(file: &Path) -> bool {
    std::fs::read(file).is_ok_and(|d| {
        String::from_utf8_lossy(&d)
            .lines()
            .any(|l| line_is_lfs(l).is_some())
    })
}

/// The pattern of an attributes line that sets `filter=lfs`.
fn line_is_lfs(line: &str) -> Option<&str> {
    let line = line.trim();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let mut it = line.split_whitespace();
    let pattern = it.next()?;
    it.any(|a| a == "filter=lfs").then_some(pattern)
}

/// Cheap check that the repository uses LFS at all: a root `.gitattributes`
/// or `info/attributes` with `filter=lfs`, or an LFS object store.
pub fn used(root: &Path, common_dir: &Path, bare: bool) -> bool {
    (!bare && has_lfs_filter(&root.join(".gitattributes")))
        || has_lfs_filter(&common_dir.join("info").join("attributes"))
        || common_dir.join("lfs").is_dir()
}

/// `RepoInfo.lfs`: None when the repository does not use LFS.
pub fn info(root: &Path, common_dir: &Path, bare: bool) -> Option<LfsInfo> {
    let mut patterns: Vec<String> = Vec::new();
    let mut add_file = |prefix: &str, data: &[u8]| {
        for l in String::from_utf8_lossy(data).lines() {
            if let Some(p) = line_is_lfs(l) {
                let p = if prefix.is_empty() {
                    p.to_string()
                } else {
                    format!("{prefix}/{}", p.trim_start_matches('/'))
                };
                if !patterns.contains(&p) {
                    patterns.push(p);
                }
            }
        }
    };
    if !bare {
        // every tracked .gitattributes, nested ones included
        if let Ok(out) =
            git::run(git::read_cmd(root).args(["ls-files", "-z", "--", ":(glob)**/.gitattributes"]))
        {
            for rel in out.stdout.split(|&b| b == 0).filter(|r| !r.is_empty()) {
                let rel = String::from_utf8_lossy(rel).into_owned();
                if let Ok(data) = std::fs::read(root.join(&rel)) {
                    let dir = rel.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
                    add_file(dir, &data);
                }
            }
        }
        // an untracked root file applies too (duplicates are skipped)
        if let Ok(data) = std::fs::read(root.join(".gitattributes")) {
            add_file("", &data);
        }
    }
    if let Ok(data) = std::fs::read(common_dir.join("info").join("attributes")) {
        add_file("", &data);
    }
    if patterns.is_empty() && !used(root, common_dir, bare) {
        return None;
    }
    Some(LfsInfo {
        installed: installed(),
        tracked_patterns: patterns,
    })
}

/// Sets `lfs` on the files whose `filter` attribute is `lfs`. Does nothing
/// when the repository does not use LFS; failures leave the flags off.
pub fn mark(root: &Path, common_dir: &Path, bare: bool, files: &mut [&mut FileChange]) {
    if files.is_empty() || !used(root, common_dir, bare) {
        return;
    }
    let mut c = git::read_cmd(root);
    c.args(["check-attr", "-z", "--stdin"]);
    if bare {
        // attributes from HEAD's tree (git >= 2.40); older gits cannot
        if git::version() < (2, 40) {
            return;
        }
        c.arg("--source=HEAD");
    }
    c.arg("filter");
    let mut input = Vec::new();
    for f in files.iter() {
        input.extend_from_slice(f.path.as_bytes());
        input.push(0);
    }
    let Ok(out) = git::run_with_input(&mut c, Some(&input)) else {
        return;
    };
    if !out.ok() {
        return;
    }
    // "<path>\0filter\0<value>\0" per path
    let fields: Vec<&[u8]> = out.stdout.split(|&b| b == 0).collect();
    let lfs: std::collections::HashSet<&[u8]> = fields
        .chunks(3)
        .filter(|t| t.len() == 3 && t[2] == b"lfs")
        .map(|t| t[0])
        .collect();
    for f in files.iter_mut() {
        f.lfs = lfs.contains(f.path.as_bytes());
    }
}

/// A Git LFS pointer: (oid, size).
pub fn parse_pointer(data: &[u8]) -> Option<(String, u64)> {
    if data.len() > MAX_POINTER {
        return None;
    }
    let text = std::str::from_utf8(data).ok()?;
    let mut lines = text.lines();
    let first = lines.next()?;
    if !(first.starts_with("version https://git-lfs.github.com/spec/")
        || first.starts_with("version https://hawser.github.com/spec/"))
    {
        return None;
    }
    let (mut oid, mut size) = (None, None);
    for l in lines {
        if let Some(v) = l.strip_prefix("oid sha256:") {
            if v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit()) {
                oid = Some(v.to_ascii_lowercase());
            }
        } else if let Some(v) = l.strip_prefix("size ") {
            size = v.trim().parse().ok();
        }
    }
    Some((oid?, size?))
}

/// The hunks of a diff compare LFS pointer texts.
pub fn hunks_are_pointers(hunks: &[Hunk]) -> bool {
    hunks.iter().any(|h| {
        h.lines.iter().any(|l| {
            l.text
                .starts_with("version https://git-lfs.github.com/spec/")
        }) && h.lines.iter().any(|l| l.text.starts_with("oid sha256:"))
    })
}

/// Where the local store keeps `oid` (`lfs.storage` or `<common dir>/lfs`).
fn object_path(root: &Path, common_dir: &Path, oid: &str) -> PathBuf {
    let base = git::run(git::read_cmd(root).args(["config", "--get", "lfs.storage"]))
        .ok()
        .filter(|o| o.ok())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty())
        .map(|s| {
            let p = PathBuf::from(s);
            if p.is_absolute() {
                p
            } else {
                common_dir.join(p)
            }
        })
        .unwrap_or_else(|| common_dir.join("lfs"));
    base.join("objects")
        .join(&oid[..2])
        .join(&oid[2..4])
        .join(oid)
}

/// Content behind a blob that may be a pointer. Returns the new
/// (data, size, truncated) and the `lfs` description, or None when `data`
/// is not a pointer.
pub fn smudge(
    root: &Path,
    common_dir: &Path,
    path: &str,
    data: &[u8],
    max: usize,
) -> Option<(Vec<u8>, u64, bool, LfsBlob)> {
    let (oid, size) = parse_pointer(data)?;
    let mut blob = LfsBlob {
        oid: oid.clone(),
        size,
        smudged: false,
    };
    let local = object_path(root, common_dir, &oid);
    if let Ok(f) = std::fs::File::open(&local) {
        let mut buf = Vec::with_capacity(max.min(size as usize));
        if f.take(max as u64).read_to_end(&mut buf).is_ok() {
            blob.smudged = true;
            let truncated = size > buf.len() as u64;
            return Some((buf, size, truncated, blob));
        }
    }
    if installed() {
        let mut c = git::read_cmd(root);
        c.args(["lfs", "smudge", "--", path]);
        if let Ok((out, more)) = git::run_capped_input(&mut c, Some(data), max) {
            if more || out.ok() {
                blob.smudged = true;
                let truncated = more || size > out.stdout.len() as u64;
                return Some((out.stdout, size, truncated, blob));
            }
            crate::log!("git lfs smudge failed: {}", out.message());
        }
    }
    let len = data.len() as u64;
    Some((data.to_vec(), len, false, blob))
}

// ───────────────────────── locks ─────────────────────────

fn not_found(message: impl Into<String>) -> RpcError {
    RpcError {
        code: ErrorCode::NotFound,
        message: message.into(),
    }
}

fn need_lfs() -> Result<(), RpcError> {
    if installed() {
        Ok(())
    } else {
        Err(not_found("git-lfs is not installed on the server"))
    }
}

/// A failed lock command: NotFound when locking is simply not available
/// for this remote, else GitFailed.
fn lock_failure(what: &str, out: &git::Output) -> RpcError {
    let msg = out.message();
    let lower = msg.to_lowercase();
    let unsupported = [
        "not supported",
        "does not support",
        "locking api",
        "404",
        "not found",
        "missing protocol",
        "no remote",
        "unsupported protocol",
        "valid git remote",
        "remote \"",
        "file://",
    ]
    .iter()
    .any(|s| lower.contains(s));
    if unsupported {
        return not_found(format!(
            "LFS locks are not available for this remote\n{msg}"
        ));
    }
    git::git_failed(what, out)
}

fn lock_of(v: &serde_json::Value, ours: Option<bool>) -> Option<LfsLockInfo> {
    let s = |k: &str| v.get(k).and_then(|x| x.as_str()).map(str::to_string);
    Some(LfsLockInfo {
        id: v.get("id").and_then(|x| match x {
            serde_json::Value::String(s) => Some(s.clone()),
            serde_json::Value::Number(n) => Some(n.to_string()),
            _ => None,
        })?,
        path: s("path")?,
        owner: v
            .get("owner")
            .and_then(|o| o.get("name"))
            .and_then(|n| n.as_str())
            .map(str::to_string),
        locked_at: s("locked_at"),
        ours,
    })
}

/// `git lfs locks --json` output, with or without `--verify`.
pub fn parse_locks(data: &[u8]) -> Vec<LfsLockInfo> {
    let Ok(v) = serde_json::from_slice::<serde_json::Value>(data) else {
        return Vec::new();
    };
    match v {
        serde_json::Value::Array(a) => a.iter().filter_map(|l| lock_of(l, None)).collect(),
        serde_json::Value::Object(o) => {
            let mut out = Vec::new();
            for (key, ours) in [("ours", true), ("theirs", false)] {
                if let Some(a) = o.get(key).and_then(|x| x.as_array()) {
                    out.extend(a.iter().filter_map(|l| lock_of(l, Some(ours))));
                }
            }
            out
        }
        _ => Vec::new(),
    }
}

/// Whether an LFS endpoint can have a locking API server: http(s), ssh://
/// or scp-like `host:path`; not a local path, `file://` or `git://`.
pub fn has_api(url: &str) -> bool {
    let u = url.trim();
    if ["https://", "http://", "ssh://", "git+ssh://", "ssh+git://"]
        .iter()
        .any(|p| u.starts_with(p))
    {
        return true;
    }
    if u.contains("://") {
        return false;
    }
    // scp-like [user@]host:path (a Windows drive letter is not a host)
    match u.find(':') {
        Some(i) => {
            let host = &u[..i];
            host.len() > 1 && !host.contains(['/', '\\'])
        }
        None => false,
    }
}

/// The LFS endpoint as git-lfs would pick it, from config alone (`git lfs
/// env` would say the same but takes seconds): `lfs.url` (also from
/// `.lfsconfig`), else the push remote's `lfsurl`, else its URL.
fn endpoint(root: &Path) -> Option<String> {
    let get = |args: &[&str]| -> Option<String> {
        let out = git::run(git::read_cmd(root).args(args)).ok()?;
        let v = String::from_utf8_lossy(&out.stdout).trim().to_string();
        (out.ok() && !v.is_empty()).then_some(v)
    };
    if let Some(u) = get(&["config", "--get", "lfs.url"]) {
        return Some(u);
    }
    if root.join(".lfsconfig").is_file() {
        if let Some(u) = get(&["config", "-f", ".lfsconfig", "--get", "lfs.url"]) {
            return Some(u);
        }
    }
    let branch = get(&["symbolic-ref", "-q", "--short", "HEAD"]);
    let remote = crate::ops::default_remote(root, branch.as_deref()).ok()?;
    get(&["config", "--get", &format!("remote.{remote}.lfsurl")])
        .or_else(|| get(&["config", "--get", &format!("remote.{remote}.url")]))
}

/// Locks need git-lfs and an API server; with no remote, or a plain path /
/// `file://` remote, git-lfs would just list nothing.
fn need_locking(root: &Path) -> Result<(), RpcError> {
    need_lfs()?;
    match endpoint(root) {
        Some(u) if has_api(&u) => Ok(()),
        Some(u) => Err(not_found(format!(
            "LFS locks are not available for this remote ({u} has no LFS server)"
        ))),
        None => Err(not_found(
            "LFS locks are not available: this repository has no remote",
        )),
    }
}

pub fn locks(root: &Path) -> Result<Vec<LfsLockInfo>, RpcError> {
    need_locking(root)?;
    let out = git::run(git::read_cmd(root).args(["lfs", "locks", "--verify", "--json"]))?;
    if out.ok() {
        return Ok(parse_locks(&out.stdout));
    }
    // servers without the verify endpoint still list locks
    let plain = git::run(git::read_cmd(root).args(["lfs", "locks", "--json"]))?;
    if plain.ok() {
        return Ok(parse_locks(&plain.stdout));
    }
    Err(lock_failure("lfs locks", &plain))
}

fn lock_path(path: &str) -> Result<(), RpcError> {
    check_rel_path(path)?;
    if path.starts_with('-') {
        return Err(RpcError {
            code: ErrorCode::BadRequest,
            message: format!("invalid path: {path:?}"),
        });
    }
    Ok(())
}

pub fn lock(root: &Path, path: &str) -> Result<Option<String>, RpcError> {
    need_locking(root)?;
    lock_path(path)?;
    let out = git::run(git::cmd(root).args(["lfs", "lock", path]))?;
    if !out.ok() {
        return Err(lock_failure("lfs lock", &out));
    }
    Ok(summary(&out))
}

pub fn unlock(root: &Path, path: &str, force: bool) -> Result<Option<String>, RpcError> {
    need_locking(root)?;
    lock_path(path)?;
    let mut c = git::cmd(root);
    c.args(["lfs", "unlock"]);
    if force {
        c.arg("--force");
    }
    let out = git::run(c.arg(path))?;
    if !out.ok() {
        return Err(lock_failure("lfs unlock", &out));
    }
    Ok(summary(&out))
}

#[cfg(test)]
mod tests {
    use super::*;

    const OID: &str = "4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393";

    #[test]
    fn pointers_are_recognised() {
        let p =
            format!("version https://git-lfs.github.com/spec/v1\noid sha256:{OID}\nsize 12345\n");
        assert_eq!(parse_pointer(p.as_bytes()), Some((OID.to_string(), 12345)));
        assert_eq!(parse_pointer(b"version 1\nsize 3\n"), None);
        assert_eq!(
            parse_pointer(b"version https://git-lfs.github.com/spec/v1\nsize 3\n"),
            None,
            "no oid"
        );
        let mut big = p.clone().into_bytes();
        big.resize(MAX_POINTER + 1, b'x');
        assert_eq!(parse_pointer(&big), None);
    }

    #[test]
    fn attribute_lines() {
        assert_eq!(
            line_is_lfs("*.psd filter=lfs diff=lfs merge=lfs -text"),
            Some("*.psd")
        );
        assert_eq!(line_is_lfs("# *.psd filter=lfs"), None);
        assert_eq!(line_is_lfs("*.txt text"), None);
    }

    #[test]
    fn endpoints_with_a_lock_server() {
        for u in [
            "https://h.example/r.git/info/lfs",
            "ssh://git@h.example/r.git",
            "git@h.example:team/r.git",
        ] {
            assert!(has_api(u), "{u}");
        }
        for u in [
            "file:///srv/r.git",
            "/srv/r.git",
            "../r.git",
            r"C:\repos\r.git",
            "C:/repos/r.git",
            "git://h.example/r.git",
        ] {
            assert!(!has_api(u), "{u}");
        }
    }

    #[test]
    fn lock_lists_with_and_without_verify() {
        let v = br#"{"ours":[{"id":"1","path":"a.psd","owner":{"name":"Ann"},"locked_at":"2026-01-02T03:04:05Z"}],"theirs":[{"id":2,"path":"b.psd","owner":{"name":"Bob"}}]}"#;
        let l = parse_locks(v);
        assert_eq!(l.len(), 2);
        assert_eq!(
            (l[0].id.as_str(), l[0].ours, l[0].owner.as_deref()),
            ("1", Some(true), Some("Ann"))
        );
        assert_eq!((l[1].id.as_str(), l[1].ours), ("2", Some(false)));
        let l = parse_locks(br#"[{"id":"9","path":"c.bin"}]"#);
        assert_eq!((l[0].path.as_str(), l[0].ours), ("c.bin", None));
        assert!(parse_locks(b"nonsense").is_empty());
    }
}
