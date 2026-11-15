//! Unified diff parsing (one file) and single-hunk patches for staging.

use std::path::Path;

use strata_protocol::{DiffLine, DiffTarget, ErrorCode, FileDiff, Hunk, LineKind, RpcError};

use crate::git;

/// Diffs longer than this many lines are cut off (`truncated = true`).
pub const MAX_LINES: usize = 5000;
/// A single line longer than this (minified code, data files) is cut for display.
pub const MAX_LINE_BYTES: usize = 4000;
/// Total text kept for display, far below the frame limit.
pub const MAX_BYTES: usize = 8 * 1024 * 1024;

/// The empty tree, for diffing a root commit (SHA-1 repositories).
const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

#[derive(Debug, Default)]
pub struct Parsed {
    /// Everything from `diff --git` up to the first hunk, byte for byte.
    pub header: Vec<u8>,
    pub binary: bool,
    pub truncated: bool,
    pub hunks: Vec<Hunk>,
    /// Raw text of each complete hunk (header line included), same order as `hunks`.
    pub raw_hunks: Vec<Vec<u8>>,
}

fn parse_range(s: &str) -> Option<(u32, u32)> {
    match s.split_once(',') {
        Some((a, b)) => Some((a.parse().ok()?, b.parse().ok()?)),
        None => Some((s.parse().ok()?, 1)),
    }
}

/// "@@ -a,b +c,d @@ ctx" → (a, b, c, d)
fn parse_hunk_header(line: &str) -> Option<(u32, u32, u32, u32)> {
    let rest = line.strip_prefix("@@ -")?;
    let (ranges, _) = rest.split_once(" @@")?;
    let (old, new) = ranges.split_once(" +")?;
    let (a, b) = parse_range(old)?;
    let (c, d) = parse_range(new)?;
    Some((a, b, c, d))
}

fn text_of(line: &[u8]) -> String {
    let body = line.strip_suffix(b"\r").unwrap_or(line);
    String::from_utf8_lossy(body).into_owned()
}

/// Parses the first file section of `git diff` output. `max_lines` caps the
/// number of diff lines kept (`None` = no cap).
pub fn parse(data: &[u8], max_lines: Option<usize>) -> Parsed {
    let mut p = Parsed::default();
    let mut lines = data.split_inclusive(|&b| b == b'\n').peekable();
    let mut seen_header = false;

    // Header: up to the first "@@" line, or the start of the next file.
    while let Some(&line) = lines.peek() {
        if line.starts_with(b"@@ ") {
            break;
        }
        if line.starts_with(b"diff ") {
            if seen_header {
                return p;
            }
            seen_header = true;
        }
        if line.starts_with(b"Binary files ") || line.starts_with(b"GIT binary patch") {
            p.binary = true;
        }
        p.header.extend_from_slice(line);
        lines.next();
    }

    let mut total = 0usize;
    let mut bytes = 0usize;
    let mut cut_line = false;
    while let Some(line) = lines.next() {
        let trimmed = line.strip_suffix(b"\n").unwrap_or(line);
        if !trimmed.starts_with(b"@@ ") {
            // next file section, or trailing noise
            break;
        }
        let header_text = text_of(trimmed);
        let Some((a, b, c, d)) = parse_hunk_header(&header_text) else {
            break;
        };
        let mut hunk = Hunk {
            header: header_text,
            old_start: a,
            old_lines: b,
            new_start: c,
            new_lines: d,
            lines: Vec::new(),
        };
        let mut raw = line.to_vec();
        let (mut old_left, mut new_left) = (b, d);
        let (mut old_no, mut new_no) = (a, c);
        let mut complete = true;
        // Consume by the counts in the header, so content lines that happen to
        // look like headers ("diff --git", "@@ ") are never misread.
        while old_left > 0 || new_left > 0 || lines.peek().is_some_and(|l| l.starts_with(b"\\")) {
            let Some(l) = lines.next() else {
                complete = false;
                break;
            };
            let body = l.strip_suffix(b"\n").unwrap_or(l);
            let (kind, text) = match body.first() {
                Some(b'+') => (LineKind::Add, &body[1..]),
                Some(b'-') => (LineKind::Remove, &body[1..]),
                Some(b' ') => (LineKind::Context, &body[1..]),
                Some(b'\\') => (LineKind::NoNewline, body),
                // some tools strip the space of an empty context line
                None => (LineKind::Context, body),
                Some(_) => {
                    complete = false;
                    break;
                }
            };
            let (o, n) = match kind {
                LineKind::Add => {
                    new_left = new_left.saturating_sub(1);
                    new_no += 1;
                    (None, Some(new_no - 1))
                }
                LineKind::Remove => {
                    old_left = old_left.saturating_sub(1);
                    old_no += 1;
                    (Some(old_no - 1), None)
                }
                LineKind::Context => {
                    old_left = old_left.saturating_sub(1);
                    new_left = new_left.saturating_sub(1);
                    old_no += 1;
                    new_no += 1;
                    (Some(old_no - 1), Some(new_no - 1))
                }
                LineKind::NoNewline => (None, None),
            };
            raw.extend_from_slice(l);
            total += 1;
            let display = max_lines.is_some();
            if max_lines.is_some_and(|m| total > m) || (display && bytes > MAX_BYTES) {
                p.truncated = true;
                continue;
            }
            let mut text = text_of(text);
            if display && text.len() > MAX_LINE_BYTES {
                let mut end = MAX_LINE_BYTES;
                while !text.is_char_boundary(end) {
                    end -= 1;
                }
                text.truncate(end);
                text.push('…');
                cut_line = true;
            }
            bytes += text.len();
            hunk.lines.push(DiffLine {
                kind,
                old_no: o,
                new_no: n,
                text,
            });
        }
        if p.truncated {
            if !hunk.lines.is_empty() {
                p.hunks.push(hunk);
            }
            // drop raw for the cut hunk; it cannot be staged from a partial view
            for _ in lines.by_ref() {}
            break;
        }
        p.hunks.push(hunk);
        if complete {
            p.raw_hunks.push(raw);
        } else {
            break;
        }
    }
    // Hunks with cut lines stay stageable: staging re-parses without caps.
    p.truncated |= cut_line;
    p
}

/// A patch that applies exactly one hunk of a parsed diff.
pub fn hunk_patch(p: &Parsed, hunk: usize) -> Option<Vec<u8>> {
    let raw = p.raw_hunks.get(hunk)?;
    let mut patch = p.header.clone();
    patch.extend_from_slice(raw);
    if !patch.ends_with(b"\n") {
        patch.push(b'\n');
    }
    Some(patch)
}

/// Rejects paths that could reach outside the work tree.
pub fn check_rel_path(path: &str) -> Result<(), RpcError> {
    let bad = path.is_empty()
        || path.starts_with('/')
        || path.contains('\0')
        || Path::new(path).is_absolute()
        || path.split(['/', '\\']).any(|c| c == "..")
        || (path.len() >= 2 && path.as_bytes()[1] == b':');
    if bad {
        return Err(RpcError {
            code: ErrorCode::BadRequest,
            message: format!("not a path inside the repository: {path}"),
        });
    }
    Ok(())
}

pub fn is_tracked(root: &Path, path: &str) -> Result<bool, RpcError> {
    let out = git::run_ok(
        git::read_cmd(root)
            .args(["ls-files", "-z", "--"])
            .arg(git::lit(path)),
        "ls-files",
    )?;
    Ok(!out.stdout.is_empty())
}

pub fn has_head(root: &Path) -> bool {
    git::run(git::read_cmd(root).args(["rev-parse", "--verify", "-q", "HEAD"]))
        .map(|o| o.ok())
        .unwrap_or(false)
}

/// For a rename or copy that ends at `path`, the source path; found with a
/// content-free name-status diff so the patch can include both sides.
fn renamed_from(root: &Path, range: &[&str], path: &str) -> Result<Option<String>, RpcError> {
    let out = git::run(
        git::read_cmd(root)
            .args(["diff", "--name-status", "-z", "-M", "--no-ext-diff"])
            .args(range),
    )?;
    if !out.ok() {
        return Ok(None);
    }
    let mut recs = out.stdout.split(|&b| b == 0);
    while let Some(status) = recs.next() {
        if status.is_empty() {
            continue;
        }
        if matches!(status[0], b'R' | b'C') {
            let old = recs.next().unwrap_or_default();
            let new = recs.next().unwrap_or_default();
            if new == path.as_bytes() {
                return Ok(Some(String::from_utf8_lossy(old).into_owned()));
            }
        } else {
            recs.next();
        }
    }
    Ok(None)
}

/// Raw `git diff` output for one file plus the rename source when there is one.
pub fn raw_diff(
    root: &Path,
    target: &DiffTarget,
    path: &str,
) -> Result<(Vec<u8>, Option<String>), RpcError> {
    check_rel_path(path)?;
    let base = [
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "-U3",
    ];
    match target {
        DiffTarget::Unstaged => {
            if !is_tracked(root, path)? {
                if !root.join(path).exists() {
                    return Err(RpcError {
                        code: ErrorCode::NotFound,
                        message: format!("no such file: {path}"),
                    });
                }
                // Untracked: show the whole file as added. Exit code 1 just
                // means "there are differences".
                let out = git::run(git::read_cmd(root).args(base).args([
                    "--no-index",
                    "--",
                    "/dev/null",
                    path,
                ]))?;
                if out.status.code().is_some_and(|c| c > 1) || out.status.code().is_none() {
                    return Err(git::git_failed("diff", &out));
                }
                return Ok((out.stdout, None));
            }
            let out = git::run_ok(
                git::read_cmd(root).args(base).arg("--").arg(git::lit(path)),
                "diff",
            )?;
            Ok((out.stdout, None))
        }
        DiffTarget::Staged => {
            let old = renamed_from(root, &["--cached"], path)?;
            let mut c = git::read_cmd(root);
            c.args(base)
                .args(["--cached", "-M", "--"])
                .arg(git::lit(path));
            if let Some(o) = &old {
                c.arg(git::lit(o));
            }
            let out = git::run_ok(&mut c, "diff")?;
            Ok((out.stdout, old))
        }
        DiffTarget::Commit { sha } => {
            if !sha.bytes().all(|b| b.is_ascii_hexdigit()) || sha.len() < 4 {
                return Err(RpcError {
                    code: ErrorCode::BadRequest,
                    message: format!("not a commit id: {sha}"),
                });
            }
            let parents = git::run_ok(
                git::read_cmd(root).args(["rev-list", "--parents", "-n1", sha, "--"]),
                "rev-list",
            )
            .map_err(|e| RpcError {
                code: ErrorCode::NotFound,
                message: e.message,
            })?;
            let line = String::from_utf8_lossy(&parents.stdout);
            let first_parent = line.split_whitespace().nth(1).map(str::to_string);
            let from = first_parent.unwrap_or_else(|| EMPTY_TREE.to_string());
            let range = [from.as_str(), sha.as_str()];
            let old = renamed_from(root, &range, path)?;
            let mut c = git::read_cmd(root);
            c.args(base)
                .arg("-M")
                .args(range)
                .arg("--")
                .arg(git::lit(path));
            if let Some(o) = &old {
                c.arg(git::lit(o));
            }
            let out = git::run_ok(&mut c, "diff")?;
            Ok((out.stdout, old))
        }
    }
}

pub fn file_diff(root: &Path, target: &DiffTarget, path: &str) -> Result<FileDiff, RpcError> {
    let (raw, old_path) = raw_diff(root, target, path)?;
    let p = parse(&raw, Some(MAX_LINES));
    Ok(FileDiff {
        path: path.to_string(),
        old_path,
        binary: p.binary,
        truncated: p.truncated,
        hunks: p.hunks,
    })
}

/// Stages hunk `hunk` of the unstaged diff, or with `reverse` unstages hunk
/// `hunk` of the staged diff.
pub fn stage_hunk(root: &Path, path: &str, hunk: u32, reverse: bool) -> Result<(), RpcError> {
    let target = if reverse {
        DiffTarget::Staged
    } else {
        DiffTarget::Unstaged
    };
    if !reverse && !is_tracked(root, path)? {
        // An untracked file is a single all-added hunk; staging it means adding the file.
        check_rel_path(path)?;
        if hunk != 0 {
            return Err(RpcError {
                code: ErrorCode::NotFound,
                message: format!("no hunk {hunk} in {path}"),
            });
        }
        git::run_ok(
            git::cmd(root).args(["add", "--"]).arg(git::lit(path)),
            "add",
        )?;
        return Ok(());
    }
    let (raw, _) = raw_diff(root, &target, path)?;
    let p = parse(&raw, None);
    if p.binary {
        return Err(RpcError {
            code: ErrorCode::BadRequest,
            message: format!("{path} is binary; stage the whole file"),
        });
    }
    let patch = hunk_patch(&p, hunk as usize).ok_or_else(|| RpcError {
        code: ErrorCode::NotFound,
        message: format!("no hunk {hunk} in {path} (the file changed; reload the diff)"),
    })?;
    let mut c = git::cmd(root);
    c.args(["apply", "--cached", "--whitespace=nowarn"]);
    if reverse {
        c.arg("-R");
    }
    c.arg("-");
    git::run_with_input(&mut c, Some(&patch))?.into_result("apply")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &[u8] = b"diff --git a/f.txt b/f.txt
index 1111111..2222222 100644
--- a/f.txt
+++ b/f.txt
@@ -1,3 +1,4 @@ fn main
 one
-two
+TWO
+two and a half
 three
@@ -10,2 +11,2 @@
 ten
-eleven
\\ No newline at end of file
+eleven
";

    #[test]
    fn parses_hunks_and_line_numbers() {
        let p = parse(SAMPLE, Some(MAX_LINES));
        assert!(!p.binary && !p.truncated);
        assert_eq!(p.hunks.len(), 2);
        let h = &p.hunks[0];
        assert_eq!(
            (h.old_start, h.old_lines, h.new_start, h.new_lines),
            (1, 3, 1, 4)
        );
        assert_eq!(h.header, "@@ -1,3 +1,4 @@ fn main");
        let rows: Vec<(LineKind, Option<u32>, Option<u32>, &str)> = h
            .lines
            .iter()
            .map(|l| (l.kind, l.old_no, l.new_no, l.text.as_str()))
            .collect();
        assert_eq!(
            rows,
            vec![
                (LineKind::Context, Some(1), Some(1), "one"),
                (LineKind::Remove, Some(2), None, "two"),
                (LineKind::Add, None, Some(2), "TWO"),
                (LineKind::Add, None, Some(3), "two and a half"),
                (LineKind::Context, Some(3), Some(4), "three"),
            ]
        );
        let h2 = &p.hunks[1];
        assert_eq!(h2.lines[2].kind, LineKind::NoNewline);
        assert_eq!(h2.lines[2].text, "\\ No newline at end of file");
        assert_eq!(h2.lines[3].new_no, Some(12));
        assert_eq!(p.raw_hunks.len(), 2);
        assert!(p.header.starts_with(b"diff --git"));
        assert!(p.header.ends_with(b"+++ b/f.txt\n"));
    }

    #[test]
    fn content_that_looks_like_headers_is_content() {
        let data = b"diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-diff --git a/y b/y\n+@@ -1 +1 @@\n context\n";
        let p = parse(data, None);
        assert_eq!(p.hunks.len(), 1);
        assert_eq!(p.hunks[0].lines.len(), 3);
        assert_eq!(p.hunks[0].lines[0].text, "diff --git a/y b/y");
    }

    #[test]
    fn single_line_ranges_and_crlf() {
        let data = b"diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\r\n+b\r\n";
        let p = parse(data, None);
        assert_eq!((p.hunks[0].old_lines, p.hunks[0].new_lines), (1, 1));
        assert_eq!(p.hunks[0].lines[0].text, "a");
        // raw keeps the CR so the patch still applies
        assert!(p.raw_hunks[0].ends_with(b"+b\r\n"));
    }

    #[test]
    fn binary_is_flagged() {
        let data = b"diff --git a/i.png b/i.png\nindex 1..2 100644\nBinary files a/i.png and b/i.png differ\n";
        let p = parse(data, None);
        assert!(p.binary);
        assert!(p.hunks.is_empty());
    }

    #[test]
    fn cuts_huge_lines_and_huge_totals() {
        // one minified line far over the per-line cap
        let long = "x".repeat(MAX_LINE_BYTES * 3);
        let data = format!("diff --git a/m b/m\n--- a/m\n+++ b/m\n@@ -1 +1 @@\n-old\n+{long}\n");
        let p = parse(data.as_bytes(), Some(MAX_LINES));
        assert!(p.truncated);
        let text = &p.hunks[0].lines[1].text;
        assert!(text.len() <= MAX_LINE_BYTES + 3 && text.ends_with('…'));
        assert_eq!(
            p.raw_hunks.len(),
            1,
            "a hunk with a cut line can still be staged"
        );
        let full = parse(data.as_bytes(), None);
        assert!(!full.truncated);
        assert_eq!(full.hunks[0].lines[1].text.len(), long.len());

        // multi-byte text is cut on a character boundary
        let wide = "한".repeat(MAX_LINE_BYTES);
        let data = format!("diff --git a/m b/m\n--- a/m\n+++ b/m\n@@ -0,0 +1 @@\n+{wide}\n");
        let p = parse(data.as_bytes(), Some(MAX_LINES));
        assert!(p.hunks[0].lines[0].text.ends_with('…'));

        // under the line cap but over the byte cap
        let line = "y".repeat(MAX_LINE_BYTES - 10);
        let n = MAX_BYTES / line.len() + 50;
        assert!(n < MAX_LINES);
        let mut data =
            format!("diff --git a/b b/b\n--- a/b\n+++ b/b\n@@ -0,0 +1,{n} @@\n").into_bytes();
        for _ in 0..n {
            data.extend_from_slice(format!("+{line}\n").as_bytes());
        }
        let p = parse(&data, Some(MAX_LINES));
        assert!(p.truncated);
        let kept: usize = p.hunks[0].lines.iter().map(|l| l.text.len()).sum();
        assert!(kept <= MAX_BYTES + MAX_LINE_BYTES, "{kept}");
    }

    #[test]
    fn truncates_long_diffs() {
        let mut data = b"diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -0,0 +1,6000 @@\n".to_vec();
        for i in 0..6000 {
            data.extend_from_slice(format!("+line {i}\n").as_bytes());
        }
        let p = parse(&data, Some(MAX_LINES));
        assert!(p.truncated);
        assert_eq!(p.hunks[0].lines.len(), MAX_LINES);
        assert!(p.raw_hunks.is_empty(), "a cut hunk must not be stageable");
        let full = parse(&data, None);
        assert!(!full.truncated);
        assert_eq!(full.hunks[0].lines.len(), 6000);
    }

    #[test]
    fn stops_at_next_file() {
        let mut data = SAMPLE.to_vec();
        data.extend_from_slice(b"diff --git a/g b/g\n--- a/g\n+++ b/g\n@@ -1 +1 @@\n-x\n+y\n");
        let p = parse(&data, None);
        assert_eq!(p.hunks.len(), 2);
    }

    #[test]
    fn hunk_patch_is_header_plus_hunk() {
        let p = parse(SAMPLE, None);
        let patch = String::from_utf8(hunk_patch(&p, 1).unwrap()).unwrap();
        assert!(patch.starts_with("diff --git a/f.txt b/f.txt\nindex"));
        assert!(patch
            .contains("@@ -10,2 +11,2 @@\n ten\n-eleven\n\\ No newline at end of file\n+eleven\n"));
        assert!(!patch.contains("@@ -1,3"));
        assert!(hunk_patch(&p, 2).is_none());
    }

    #[test]
    fn rejects_escaping_paths() {
        for bad in ["", "/etc/passwd", "../x", "a/../../x", "a\\..\\x", "C:\\x"] {
            assert!(check_rel_path(bad).is_err(), "{bad}");
        }
        for ok in ["a", "dir/a b.txt", "한글/파일", ".hidden", "a..b"] {
            assert!(check_rel_path(ok).is_ok(), "{ok}");
        }
    }
}
