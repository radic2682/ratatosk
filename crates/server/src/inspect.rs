//! Read-only views beyond the graph: compare, file history, blame, blobs,
//! the commit message template.

use std::collections::HashMap;
use std::io::Read;
use std::path::Path;

use ratatosk_protocol::{BlameLine, ErrorCode, FileChange, HistoryEntry, RpcError};

use crate::diff::{check_rel_path, check_rev};
use crate::{fsops, git, repo};

/// Files listed by Compare at most.
pub const MAX_COMPARE_FILES: usize = 3000;
/// Lines returned by Blame at most.
pub const MAX_BLAME_LINES: usize = 20_000;
/// Largest blob sent (before base64), to stay well inside one frame.
pub const MAX_BLOB_BYTES: u32 = 32 * 1024 * 1024;
/// Largest commit template read.
pub const MAX_TEMPLATE: usize = 64 * 1024;
/// Entries returned by FileHistory at most.
pub const MAX_HISTORY: u32 = 10_000;

fn bad(message: impl Into<String>) -> RpcError {
    RpcError {
        code: ErrorCode::BadRequest,
        message: message.into(),
    }
}

/// Files changed between `from` and `to` (the work tree when `None`).
pub fn compare(
    root: &Path,
    from: &str,
    to: Option<&str>,
) -> Result<(Vec<FileChange>, bool), RpcError> {
    check_rev("revision", from)?;
    let mut c = git::read_cmd(root);
    c.args([
        "diff",
        "--raw",
        "--numstat",
        "-z",
        "-M",
        "--no-ext-diff",
        "--no-textconv",
        from,
    ]);
    if let Some(t) = to {
        check_rev("revision", t)?;
        c.arg(t);
    }
    c.arg("--");
    let out = git::run_ok(&mut c, "diff")?;
    let mut files = repo::parse_raw_numstat(&out.stdout);
    let truncated = files.len() > MAX_COMPARE_FILES;
    files.truncate(MAX_COMPARE_FILES);
    Ok((files, truncated))
}

/// `git log --follow` records: `\x1e` + fields split by `\x1f` + `\0\n` + path + `\0`.
pub fn parse_history(data: &[u8], fallback_path: &str) -> Vec<HistoryEntry> {
    let mut out: Vec<HistoryEntry> = Vec::new();
    for rec in data.split(|&b| b == 0x1e).filter(|r| !r.is_empty()) {
        let (head, rest) = match rec.iter().position(|&b| b == 0) {
            Some(i) => (&rec[..i], &rec[i + 1..]),
            None => (rec, &b""[..]),
        };
        let head = String::from_utf8_lossy(head);
        let mut f = head.splitn(4, '\x1f');
        let (Some(sha), Some(author), Some(time), Some(summary)) =
            (f.next(), f.next(), f.next(), f.next())
        else {
            continue;
        };
        let rest = rest.strip_prefix(b"\n").unwrap_or(rest);
        let path_bytes = rest.split(|&b| b == 0).next().unwrap_or_default();
        // merges list no files; they keep the path of the newer entry
        let path = if path_bytes.is_empty() {
            out.last()
                .map(|e| e.path.clone())
                .unwrap_or_else(|| fallback_path.to_string())
        } else {
            String::from_utf8_lossy(path_bytes).into_owned()
        };
        let sha = sha.trim().to_string();
        out.push(HistoryEntry {
            short: sha.chars().take(7).collect(),
            sha,
            summary: summary.trim_end().to_string(),
            author: author.to_string(),
            time: time.trim().parse().unwrap_or(0),
            path,
        });
    }
    out
}

pub fn file_history(root: &Path, path: &str, limit: u32) -> Result<Vec<HistoryEntry>, RpcError> {
    check_rel_path(path)?;
    let limit = limit.clamp(1, MAX_HISTORY);
    let out = git::run_ok(
        git::read_cmd(root)
            .args([
                "log",
                "--follow",
                "-z",
                "--name-only",
                "--no-color",
                "--format=%x1e%H%x1f%an%x1f%at%x1f%s",
            ])
            .arg(format!("-n{limit}"))
            .arg("--")
            .arg(git::lit(path)),
        "log",
    )?;
    Ok(parse_history(&out.stdout, path))
}

/// `git blame --porcelain` → lines, at most `max`; the flag says more existed.
pub fn parse_blame(data: &[u8], max: usize) -> (Vec<BlameLine>, bool) {
    struct Meta {
        author: String,
        time: i64,
        summary: String,
    }
    let mut metas: HashMap<String, Meta> = HashMap::new();
    let mut out = Vec::new();
    let mut current: Option<(String, u32)> = None;
    for line in data.split(|&b| b == b'\n') {
        if let Some(text) = line.strip_prefix(b"\t") {
            let Some((sha, line_no)) = current.take() else {
                continue;
            };
            if out.len() >= max {
                return (out, true);
            }
            let m = metas.get(&sha);
            out.push(BlameLine {
                author: m.map(|m| m.author.clone()).unwrap_or_default(),
                time: m.map(|m| m.time).unwrap_or(0),
                summary: m.map(|m| m.summary.clone()).unwrap_or_default(),
                line_no,
                text: String::from_utf8_lossy(text.strip_suffix(b"\r").unwrap_or(text))
                    .into_owned(),
                sha,
            });
            continue;
        }
        let s = String::from_utf8_lossy(line);
        let mut parts = s.split(' ');
        let first = parts.next().unwrap_or("");
        if first.len() >= 40 && first.bytes().all(|b| b.is_ascii_hexdigit()) {
            // "<sha> <orig line> <final line> [<group size>]"
            let final_no = parts.nth(1).and_then(|n| n.parse().ok()).unwrap_or(0);
            metas.entry(first.to_string()).or_insert(Meta {
                author: String::new(),
                time: 0,
                summary: String::new(),
            });
            current = Some((first.to_string(), final_no));
            continue;
        }
        let Some((sha, _)) = &current else { continue };
        let Some(m) = metas.get_mut(sha) else {
            continue;
        };
        if let Some(v) = s.strip_prefix("author ") {
            m.author = v.to_string();
        } else if let Some(v) = s.strip_prefix("author-time ") {
            m.time = v.trim().parse().unwrap_or(0);
        } else if let Some(v) = s.strip_prefix("summary ") {
            m.summary = v.to_string();
        }
    }
    (out, false)
}

pub fn blame(
    root: &Path,
    path: &str,
    rev: Option<&str>,
) -> Result<(Vec<BlameLine>, bool), RpcError> {
    check_rel_path(path)?;
    let mut c = git::read_cmd(root);
    c.args(["blame", "--porcelain"]);
    if let Some(r) = rev {
        check_rev("revision", r)?;
        c.arg(r);
    }
    // blame takes a plain path after "--", not a pathspec
    c.arg("--").arg(path);
    let out = git::run_ok(&mut c, "blame")?;
    Ok(parse_blame(&out.stdout, MAX_BLAME_LINES))
}

pub fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut s = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (b[0] as u32) << 16 | (b[1] as u32) << 8 | b[2] as u32;
        s.push(T[(n >> 18) as usize & 63] as char);
        s.push(T[(n >> 12) as usize & 63] as char);
        s.push(if chunk.len() > 1 {
            T[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        s.push(if chunk.len() > 2 {
            T[n as usize & 63] as char
        } else {
            '='
        });
    }
    s
}

/// File contents: the work tree (`rev: None`), the index (`":"`) or a
/// revision. Returns (data, full size, truncated).
pub fn blob(
    root: &Path,
    rev: Option<&str>,
    path: &str,
    max_bytes: u32,
) -> Result<(Vec<u8>, u64, bool), RpcError> {
    check_rel_path(path)?;
    let max = max_bytes.min(MAX_BLOB_BYTES) as usize;
    match rev {
        None => {
            let full = root.join(path);
            // A symlink (or a symlinked directory on the way) could point
            // outside the repository; resolve it and check.
            let real = std::fs::canonicalize(&full).map_err(|e| RpcError {
                code: ErrorCode::NotFound,
                message: format!("cannot read file\n{path}: {e}"),
            })?;
            let real_root = std::fs::canonicalize(root)
                .map_err(|e| git::internal(format!("cannot resolve repository\n{e}")))?;
            if !real.starts_with(&real_root) {
                return Err(bad(format!("{path} points outside the repository")));
            }
            if !real.is_file() {
                return Err(bad(format!("{path} is not a file")));
            }
            let size = std::fs::metadata(&real).map(|m| m.len()).unwrap_or(0);
            let mut data = Vec::with_capacity(max.min(size as usize));
            std::fs::File::open(&real)
                .and_then(|f| f.take(max as u64).read_to_end(&mut data))
                .map_err(|e| git::internal(format!("cannot read file\n{path}: {e}")))?;
            Ok((data, size, size > max as u64))
        }
        Some(r) => {
            let object = if r == ":" {
                format!(":{path}")
            } else {
                check_rev("revision", r)?;
                format!("{r}:{path}")
            };
            let size_out = git::run(git::read_cmd(root).args(["cat-file", "-s", &object]))?;
            if !size_out.ok() {
                return Err(RpcError {
                    code: ErrorCode::NotFound,
                    message: format!("no such file at {r}\n{}", size_out.message()),
                });
            }
            let size: u64 = String::from_utf8_lossy(&size_out.stdout)
                .trim()
                .parse()
                .unwrap_or(0);
            let (out, more) =
                git::run_capped(git::read_cmd(root).args(["cat-file", "blob", &object]), max)?;
            if !more && !out.ok() {
                return Err(git::git_failed("cat-file", &out));
            }
            Ok((out.stdout, size, more || size > max as u64))
        }
    }
}

/// Contents of the file `commit.template` names, if set and readable.
pub fn commit_template(root: &Path) -> Result<Option<String>, RpcError> {
    let out = git::run(git::read_cmd(root).args(["config", "--get", "commit.template"]))?;
    if !out.ok() {
        return Ok(None);
    }
    let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if raw.is_empty() {
        return Ok(None);
    }
    let path = fsops::expand(&raw)?;
    let path = if path.is_absolute() {
        path
    } else {
        root.join(path)
    };
    let Ok(f) = std::fs::File::open(&path) else {
        return Ok(None);
    };
    let mut data = Vec::new();
    f.take(MAX_TEMPLATE as u64)
        .read_to_end(&mut data)
        .map_err(|e| git::internal(format!("cannot read commit template\n{e}")))?;
    let mut text = String::from_utf8_lossy(&data).into_owned();
    // the cut may have split a multi-byte character at the end
    while text.ends_with('\u{FFFD}') && data.len() == MAX_TEMPLATE {
        text.pop();
    }
    Ok(Some(text))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_records_follow_renames_and_merges() {
        let mut d = Vec::new();
        d.extend_from_slice(
            b"\x1eaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\x1fAnn\x1f300\x1ffour\0\nc d.txt\0",
        );
        d.extend_from_slice(
            b"\x1ebbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\x1fBob\x1f200\x1fmerge it\0",
        );
        d.extend_from_slice(b"\x1ecccccccccccccccccccccccccccccccccccccccc\x1fAnn\x1f100\x1fone \x1f odd\0\na b.txt\0");
        let h = parse_history(&d, "c d.txt");
        assert_eq!(h.len(), 3);
        assert_eq!(
            (h[0].short.as_str(), h[0].path.as_str(), h[0].time),
            ("aaaaaaa", "c d.txt", 300)
        );
        assert_eq!(h[1].path, "c d.txt", "merge keeps the newer path");
        assert_eq!(h[2].path, "a b.txt");
        assert_eq!(h[2].summary, "one \x1f odd");
    }

    #[test]
    fn blame_porcelain_with_repeated_commits_and_cap() {
        let a = "a".repeat(40);
        let b = "b".repeat(40);
        let data = format!(
            "{a} 1 1 2\nauthor Ann\nauthor-mail <a@example.com>\nauthor-time 100\nsummary first\nfilename f\n\tline one\n{a} 2 2\n\tline two\n{b} 1 3 1\nauthor Bob\nauthor-time 200\nsummary second\nprevious {a} f\nfilename f\n\tline\tthree\n"
        );
        let (lines, more) = parse_blame(data.as_bytes(), 100);
        assert!(!more);
        assert_eq!(lines.len(), 3);
        assert_eq!(
            (
                lines[1].author.as_str(),
                lines[1].line_no,
                lines[1].text.as_str()
            ),
            ("Ann", 2, "line two")
        );
        assert_eq!(
            (
                lines[2].sha.as_str(),
                lines[2].time,
                lines[2].summary.as_str()
            ),
            (b.as_str(), 200, "second")
        );
        assert_eq!(lines[2].text, "line\tthree");
        let (lines, more) = parse_blame(data.as_bytes(), 2);
        assert!(more);
        assert_eq!(lines.len(), 2);
    }

    #[test]
    fn base64_matches_known_vectors() {
        for (i, o) in [
            ("", ""),
            ("f", "Zg=="),
            ("fo", "Zm8="),
            ("foo", "Zm9v"),
            ("foobar", "Zm9vYmFy"),
        ] {
            assert_eq!(base64(i.as_bytes()), o);
        }
        assert_eq!(base64(&[0xff, 0xfe, 0x00]), "//4A");
    }
}
