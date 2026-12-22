//! Unified diff parsing (one file), hunk and line patches for staging and
//! discarding.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use ratatosk_protocol::{DiffLine, DiffTarget, ErrorCode, FileDiff, Hunk, LineKind, RpcError};

use crate::git::{self, Output};
use crate::graph::stable_hash;

/// Diffs longer than this many lines are cut off (`truncated = true`).
pub const MAX_LINES: usize = 5000;
/// A single line longer than this (minified code, data files) is cut for display.
pub const MAX_LINE_BYTES: usize = 4000;
/// Total text kept for display, far below the frame limit.
pub const MAX_BYTES: usize = 8 * 1024 * 1024;

/// The empty tree, for diffing a root commit (SHA-1 repositories).
const EMPTY_TREE: &str = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/// Hunk ids of a whitespace-ignoring diff start with this; such hunks do not
/// match the file and can never be staged.
const WS_ID_PREFIX: &str = "w-";

pub const STALE_DIFF: &str = "The diff changed; refresh and try again.";

fn bad(message: impl Into<String>) -> RpcError {
    RpcError {
        code: ErrorCode::BadRequest,
        message: message.into(),
    }
}

fn not_found(message: impl Into<String>) -> RpcError {
    RpcError {
        code: ErrorCode::NotFound,
        message: message.into(),
    }
}

#[derive(Debug, Default)]
pub struct Parsed {
    /// Everything from `diff --git` up to the first hunk, byte for byte.
    pub header: Vec<u8>,
    pub binary: bool,
    pub truncated: bool,
    pub hunks: Vec<Hunk>,
    /// Raw text of each hunk (header line included), aligned with `hunks`;
    /// `None` when the hunk is incomplete.
    pub raw_hunks: Vec<Option<Vec<u8>>>,
    /// More than one file section (a type change: file ⇄ symlink).
    pub multi_section: bool,
}

impl Parsed {
    /// Only a mode change (or another header-only change): nothing to stage by hunk.
    fn header_only(&self) -> bool {
        self.hunks.is_empty() && !self.binary
    }

    fn has_mode_change(&self) -> bool {
        header_lines(&self.header)
            .any(|l| l.starts_with(b"old mode ") || l.starts_with(b"new mode "))
    }
}

fn header_lines(h: &[u8]) -> impl Iterator<Item = &[u8]> {
    h.split_inclusive(|&b| b == b'\n')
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

/// Short, stable id of a hunk's exact text.
pub fn hunk_id(raw: &[u8]) -> String {
    format!("{:012x}", stable_hash(raw) & 0xffff_ffff_ffff)
}

/// Parses `git diff` output for one path. `max_lines` caps the lines kept
/// for display (`None` = no cap, for building patches). A second file
/// section (type change) is appended, with every hunk marked incomplete.
pub fn parse(data: &[u8], max_lines: Option<usize>) -> Parsed {
    let mut p = Parsed::default();
    let mut lines = data.split_inclusive(|&b| b == b'\n').peekable();
    let display = max_lines.is_some();
    let mut total = 0usize;
    let mut bytes = 0usize;
    let mut cut_line = false;
    let mut section = 0usize;

    'sections: while lines.peek().is_some() {
        // Header: up to the first "@@" line or the next "diff " line.
        let mut seen_diff_line = false;
        while let Some(&line) = lines.peek() {
            if line.starts_with(b"@@ ") {
                break;
            }
            if line.starts_with(b"diff ") {
                if seen_diff_line {
                    break;
                }
                seen_diff_line = true;
            }
            if line.starts_with(b"Binary files ") || line.starts_with(b"GIT binary patch") {
                p.binary = true;
            }
            if section == 0 {
                p.header.extend_from_slice(line);
            }
            lines.next();
        }
        if section > 0 && seen_diff_line {
            p.multi_section = true;
        }

        while let Some(&line) = lines.peek() {
            let trimmed = line.strip_suffix(b"\n").unwrap_or(line);
            if trimmed.starts_with(b"diff ") {
                section += 1;
                continue 'sections;
            }
            lines.next();
            if !trimmed.starts_with(b"@@ ") {
                continue; // trailing noise
            }
            let header_text = text_of(trimmed);
            let Some((a, b, c, d)) = parse_hunk_header(&header_text) else {
                break 'sections;
            };
            let mut hunk = Hunk {
                id: String::new(),
                complete: true,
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
            // Consume by the counts in the header, so content lines that look
            // like headers ("diff --git", "@@ ") are never misread.
            while old_left > 0 || new_left > 0 || lines.peek().is_some_and(|l| l.starts_with(b"\\"))
            {
                let Some(&l) = lines.peek() else {
                    hunk.complete = false;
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
                        hunk.complete = false;
                        break;
                    }
                };
                lines.next();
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
                if max_lines.is_some_and(|m| total > m) || (display && bytes > MAX_BYTES) {
                    p.truncated = true;
                    hunk.complete = false;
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
            hunk.id = hunk_id(&raw);
            if section > 0 {
                hunk.complete = false;
            }
            let complete = hunk.complete;
            if !hunk.lines.is_empty() || complete {
                p.raw_hunks.push(complete.then_some(raw));
                p.hunks.push(hunk);
            }
            if p.truncated || !complete {
                break 'sections;
            }
        }
        break;
    }
    if p.multi_section {
        for h in &mut p.hunks {
            h.complete = false;
        }
        p.raw_hunks.fill(None);
    }
    // Hunks with cut lines stay stageable: staging re-parses without caps.
    p.truncated |= cut_line;
    p
}

/// C-style quoting git uses for paths in patch headers, when needed.
fn quote_path(prefix: &str, path: &str) -> String {
    let needs = path
        .chars()
        .any(|c| c == '"' || c == '\\' || c.is_control());
    if !needs {
        return format!("{prefix}{path}");
    }
    let mut s = String::from("\"");
    s.push_str(prefix);
    for c in path.chars() {
        match c {
            '"' => s.push_str("\\\""),
            '\\' => s.push_str("\\\\"),
            '\n' => s.push_str("\\n"),
            '\t' => s.push_str("\\t"),
            c if c.is_control() => s.push_str(&format!("\\{:03o}", c as u32)),
            c => s.push(c),
        }
    }
    s.push('"');
    s
}

/// Header of an ordinary change to `path`.
fn plain_header(path: &str) -> Vec<u8> {
    let a = quote_path("a/", path);
    let b = quote_path("b/", path);
    format!("diff --git {a} {b}\n--- {a}\n+++ {b}\n").into_bytes()
}

fn is_new_or_deleted(p: &Parsed) -> bool {
    header_lines(&p.header)
        .any(|l| l.starts_with(b"new file mode") || l.starts_with(b"deleted file mode"))
}

/// Header for a single-hunk patch. Mode lines are dropped (staging a hunk
/// must not also stage a chmod); for a rename the header names only the new
/// path, so reversing one hunk undoes that hunk instead of the whole rename.
fn patch_header(p: &Parsed, path: &str) -> Vec<u8> {
    let renamed = header_lines(&p.header)
        .any(|l| l.starts_with(b"rename from ") || l.starts_with(b"copy from "));
    if renamed {
        return plain_header(path);
    }
    let new_or_deleted = is_new_or_deleted(p);
    header_lines(&p.header)
        .filter(|l| new_or_deleted || !(l.starts_with(b"old mode ") || l.starts_with(b"new mode ")))
        .flatten()
        .copied()
        .collect()
}

/// A patch that applies exactly one hunk of a parsed diff.
pub fn hunk_patch(p: &Parsed, path: &str, hunk: usize) -> Option<Vec<u8>> {
    let raw = p.raw_hunks.get(hunk)?.as_ref()?;
    let mut patch = patch_header(p, path);
    patch.extend_from_slice(raw);
    if !patch.ends_with(b"\n") {
        patch.push(b'\n');
    }
    Some(patch)
}

/// How unselected lines are treated when building a partial hunk.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Keep {
    /// Applying forward (stage): unselected removals stay (as context),
    /// unselected additions are left out.
    Forward,
    /// Applying in reverse (unstage, discard): unselected additions stay (as
    /// context), unselected removals are left out.
    Reverse,
}

/// One line of a hunk, without its sign and newline.
struct HunkLine<'a> {
    sign: u8,
    text: &'a [u8],
    /// Ends in a newline (false only for the last line of a file).
    eol: bool,
    picked: bool,
}

/// The lines of a run of changes, in patch order, reduced to the selected ones.
/// `rows` are the lines the patched file has now: unselected ones stay as
/// context. A selected line of the `other` side goes where the nearest
/// selected row at or above it is (else the first one), so a replaced line
/// keeps its place among the rows that stay. With no row selected the run
/// keeps the order it is shown in.
fn order_run<'a, 'b>(
    rows: &[&'b HunkLine<'a>],
    other: &[&'b HunkLine<'a>],
    keep: Keep,
    out: &mut Vec<(u8, &'b HunkLine<'a>)>,
) {
    // A last line that only gained or lost its newline is on both sides:
    // what is above and below it stays there.
    let same = rows.iter().enumerate().find_map(|(i, r)| {
        let twin = |o: &&HunkLine| o.text == r.text && o.eol != r.eol;
        Some((i, other.iter().position(twin)?))
    });
    if let Some((i, j)) = same.filter(|_| rows.len() + other.len() > 2) {
        order_run(&rows[..i], &other[..j], keep, out);
        order_run(&rows[i..=i], &other[j..=j], keep, out);
        return order_run(&rows[i + 1..], &other[j + 1..], keep, out);
    }
    let anchors: Vec<usize> = (0..rows.len()).filter(|&i| rows[i].picked).collect();
    let place = |j: usize| {
        let above = anchors.iter().rev().find(|&&i| i <= j);
        above.or(anchors.first()).copied()
    };
    let moved: Vec<(Option<usize>, &'b HunkLine<'a>)> = (0..other.len())
        .filter(|&j| other[j].picked)
        .map(|j| (place(j), other[j]))
        .collect();
    let at = |row: Option<usize>| {
        let here = moved.iter().filter(move |(r, _)| *r == row);
        here.map(|&(_, l)| (l.sign, l))
    };
    if keep == Keep::Reverse {
        out.extend(at(None));
    }
    for (i, &row) in rows.iter().enumerate() {
        let sign = if row.picked { row.sign } else { b' ' };
        if keep == Keep::Forward {
            out.push((sign, row));
            out.extend(at(Some(i)));
        } else {
            out.extend(at(Some(i)));
            out.push((sign, row));
        }
    }
    if keep == Keep::Forward {
        out.extend(at(None));
    }
}

/// One hunk reduced to the selected lines (indexes into `Hunk.lines`).
pub fn lines_patch(
    p: &Parsed,
    path: &str,
    hunk: usize,
    selected: &[u32],
    keep: Keep,
) -> Result<Vec<u8>, RpcError> {
    let raw = p
        .raw_hunks
        .get(hunk)
        .and_then(Option::as_ref)
        .ok_or_else(|| not_found(format!("no complete hunk {hunk} in {path}")))?;
    let h = &p.hunks[hunk];
    let selected: HashSet<usize> = selected.iter().map(|&i| i as usize).collect();
    let mut lines: Vec<HunkLine> = Vec::new();
    for (i, line) in raw.split_inclusive(|&b| b == b'\n').skip(1).enumerate() {
        let line = line.strip_suffix(b"\n").unwrap_or(line);
        let sign = match line.first() {
            Some(b'\\') => {
                // "\ No newline" belongs to the line before it
                if let Some(l) = lines.last_mut() {
                    l.eol = false;
                }
                continue;
            }
            Some(&s @ (b'+' | b'-')) => s,
            _ => b' ',
        };
        lines.push(HunkLine {
            sign,
            text: line.get(1..).unwrap_or_default(),
            eol: true,
            picked: sign != b' ' && selected.contains(&i),
        });
    }
    if !lines.iter().any(|l| l.picked) {
        return Err(bad("no changed lines selected"));
    }
    // `before` signs the lines the patched file has now, `after` its result
    let (before, after) = match keep {
        Keep::Forward => (b'-', b'+'),
        Keep::Reverse => (b'+', b'-'),
    };
    let mut picked: Vec<(u8, &HunkLine)> = Vec::new();
    for run in lines.chunk_by(|a, b| (a.sign == b' ') == (b.sign == b' ')) {
        if run[0].sign == b' ' {
            picked.extend(run.iter().map(|l| (b' ', l)));
        } else {
            let (rows, other): (Vec<_>, Vec<_>) = run.iter().partition(|l| l.sign == before);
            order_run(&rows, &other, keep, &mut picked);
        }
    }
    let last = picked.iter().rposition(|&(s, _)| s != before);
    let mut body: Vec<u8> = Vec::new();
    let (mut old_n, mut new_n) = (0u32, 0u32);
    let mut push = |sign: u8, text: &[u8], eol: bool| {
        old_n += (sign != b'+') as u32;
        new_n += (sign != b'-') as u32;
        body.push(sign);
        body.extend_from_slice(text);
        body.push(b'\n');
        if !eol {
            body.extend_from_slice(b"\\ No newline at end of file\n");
        }
    };
    for (i, &(sign, l)) in picked.iter().enumerate() {
        // a line that is no longer the last one needs a newline
        let eol = l.eol || last != Some(i);
        if sign == b' ' && eol != l.eol {
            push(b'-', l.text, if before == b'-' { l.eol } else { eol });
            push(b'+', l.text, if before == b'+' { l.eol } else { eol });
        } else {
            push(sign, l.text, if sign == after { eol } else { l.eol });
        }
    }
    // a new or deleted file with lines left on both sides is an ordinary change
    let mut patch = if old_n > 0 && new_n > 0 && is_new_or_deleted(p) {
        plain_header(path)
    } else {
        patch_header(p, path)
    };
    let start = |at: u32, n: u32| if n > 0 { at.max(1) } else { at };
    patch.extend_from_slice(
        format!(
            "@@ -{},{} +{},{} @@\n",
            start(h.old_start, old_n),
            old_n,
            start(h.new_start, new_n),
            new_n
        )
        .as_bytes(),
    );
    patch.extend_from_slice(&body);
    Ok(patch)
}

/// Rejects paths that could reach outside the work tree, and names that
/// came through as lossy UTF-8 (git would not find them).
pub fn check_rel_path(path: &str) -> Result<(), RpcError> {
    let drive = cfg!(windows)
        && path.len() >= 2
        && path.as_bytes()[0].is_ascii_alphabetic()
        && path.as_bytes()[1] == b':';
    let escapes = path.is_empty()
        || path.starts_with('/')
        || path.contains('\0')
        || Path::new(path).is_absolute()
        || path.split(['/', '\\']).any(|c| c == "..")
        || drive;
    if escapes {
        return Err(bad(format!("not a path inside the repository\n{path}")));
    }
    if path.contains('\u{FFFD}') {
        return Err(bad(format!(
            "file name is not valid UTF-8; use a terminal for this file\n{path}"
        )));
    }
    Ok(())
}

/// Rejects revisions and names git would read as options.
pub fn check_rev(what: &str, s: &str) -> Result<(), RpcError> {
    if s.is_empty() || s.starts_with('-') || s.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(bad(format!("invalid {what}: {s:?}")));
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

/// The ones of `paths` that git tracks (for a directory: something in it).
pub fn tracked(root: &Path, paths: &[String]) -> Result<Vec<String>, RpcError> {
    let outs = git::run_paths(
        || git::read_cmd(root),
        &["ls-files", "-z"],
        paths,
        None,
        Output::ok,
    )?;
    let mut known: HashSet<String> = HashSet::new();
    for file in outs.iter().flat_map(|o| o.stdout.split(|&b| b == 0)) {
        let file = String::from_utf8_lossy(file);
        for (i, _) in file.match_indices('/') {
            known.insert(file[..i].to_string());
        }
        known.insert(file.into_owned());
    }
    let is_known = |p: &&String| known.contains(p.trim_end_matches('/'));
    Ok(paths.iter().filter(is_known).cloned().collect())
}

/// Paths in `git diff --name-only` output for `args` (NUL-separated).
fn diff_names(root: &Path, args: &[&str]) -> Result<HashSet<String>, RpcError> {
    let out = git::run_ok(
        git::read_cmd(root)
            .args(["diff", "--name-only", "-z", "--no-ext-diff", "--no-renames"])
            .args(args)
            .arg("--"),
        "diff",
    )?;
    let names = out.stdout.split(|&b| b == 0).filter(|n| !n.is_empty());
    Ok(names
        .map(|n| String::from_utf8_lossy(n).into_owned())
        .collect())
}

/// Files only marked with `git add -N`: their content is nowhere but in the
/// work tree, and the index holds an empty stand-in.
pub fn intent_to_add(root: &Path) -> Result<HashSet<String>, RpcError> {
    diff_names(root, &["--diff-filter=A"])
}

/// Files whose deletion is staged (a rename's old path included).
pub fn staged_deletions(root: &Path) -> Result<HashSet<String>, RpcError> {
    diff_names(root, &["--cached", "--diff-filter=D"])
}

pub fn is_unmerged(root: &Path, path: &str) -> Result<bool, RpcError> {
    let out = git::run_ok(
        git::read_cmd(root)
            .args(["ls-files", "-u", "-z", "--"])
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

/// Renames and copies in a diff: new path → old path, from a content-free
/// name-status diff.
pub fn renames(root: &Path, range: &[&str]) -> Result<HashMap<String, String>, RpcError> {
    let out = git::run(
        git::read_cmd(root)
            .args(["diff", "--name-status", "-z", "-M", "--no-ext-diff"])
            .args(range)
            .arg("--"),
    )?;
    let mut map = HashMap::new();
    if !out.ok() {
        return Ok(map);
    }
    let mut recs = out.stdout.split(|&b| b == 0);
    while let Some(status) = recs.next() {
        if status.is_empty() {
            continue;
        }
        if matches!(status[0], b'R' | b'C') {
            let old = recs.next().unwrap_or_default();
            let new = recs.next().unwrap_or_default();
            map.insert(
                String::from_utf8_lossy(new).into_owned(),
                String::from_utf8_lossy(old).into_owned(),
            );
        } else {
            recs.next();
        }
    }
    Ok(map)
}

/// `git diff` output for one path, with what the caller needs to know about it.
pub struct RawDiff {
    pub bytes: Vec<u8>,
    pub old_path: Option<String>,
    /// The path is in conflict: the diff is ours vs the work tree and cannot be staged.
    pub unmerged: bool,
    pub untracked: bool,
}

fn base_args(ignore_whitespace: bool) -> Vec<&'static str> {
    // Fixed prefixes: a user's diff.noprefix / mnemonicPrefix would make the
    // patches apply to the wrong path.
    let mut v = vec![
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "-U3",
    ];
    if ignore_whitespace {
        v.push("-w");
    }
    v
}

fn first_parent_or_empty(root: &Path, sha: &str) -> Result<String, RpcError> {
    let parents = git::run_ok(
        git::read_cmd(root).args(["rev-list", "--parents", "-n1", sha, "--"]),
        "rev-list",
    )
    .map_err(|e| not_found(e.message))?;
    let line = String::from_utf8_lossy(&parents.stdout);
    Ok(line
        .split_whitespace()
        .nth(1)
        .map(str::to_string)
        .unwrap_or_else(|| EMPTY_TREE.to_string()))
}

/// Diff between two tree-ish revisions (or a revision and the work tree), with rename detection.
fn range_diff(root: &Path, args: &[&str], range: &[&str], path: &str) -> Result<RawDiff, RpcError> {
    let old = renames(root, range)?.remove(path);
    let mut c = git::read_cmd(root);
    c.args(args)
        .arg("-M")
        .args(range)
        .arg("--")
        .arg(git::lit(path));
    if let Some(o) = &old {
        c.arg(git::lit(o));
    }
    let out = git::run_ok(&mut c, "diff")?;
    Ok(RawDiff {
        bytes: out.stdout,
        old_path: old,
        unmerged: false,
        untracked: false,
    })
}

pub fn raw_diff(
    root: &Path,
    target: &DiffTarget,
    path: &str,
    ignore_whitespace: bool,
) -> Result<RawDiff, RpcError> {
    check_rel_path(path)?;
    let args = base_args(ignore_whitespace);
    match target {
        DiffTarget::Unstaged => {
            if !is_tracked(root, path)? {
                let full = root.join(path);
                if full.is_dir() {
                    return Err(bad(format!(
                        "{path} is a directory (probably a nested repository); it has no diff"
                    )));
                }
                if !full.exists() && std::fs::symlink_metadata(&full).is_err() {
                    return Err(not_found(format!("no such file\n{path}")));
                }
                // Untracked: the whole file as added. Exit code 1 just means
                // "there are differences".
                let out = git::run(git::read_cmd(root).args(&args).args([
                    "--no-index",
                    "--",
                    "/dev/null",
                    path,
                ]))?;
                if out.status.code().is_none_or(|c| c > 1) {
                    return Err(git::git_failed("diff", &out));
                }
                return Ok(RawDiff {
                    bytes: out.stdout,
                    old_path: None,
                    unmerged: false,
                    untracked: true,
                });
            }
            if is_unmerged(root, path)? {
                // Our side against the work tree: shows the conflict markers
                // as an ordinary two-way diff.
                let out = git::run(
                    git::read_cmd(root)
                        .args(&args)
                        .args(["-2", "--"])
                        .arg(git::lit(path)),
                )?;
                if out.status.code().is_none_or(|c| c > 1) {
                    return Err(git::git_failed("diff", &out));
                }
                return Ok(RawDiff {
                    bytes: out.stdout,
                    old_path: None,
                    unmerged: true,
                    untracked: false,
                });
            }
            let out = git::run_ok(
                git::read_cmd(root)
                    .args(&args)
                    .arg("--")
                    .arg(git::lit(path)),
                "diff",
            )?;
            Ok(RawDiff {
                bytes: out.stdout,
                old_path: None,
                unmerged: false,
                untracked: false,
            })
        }
        DiffTarget::Staged => range_diff(root, &args, &["--cached"], path),
        DiffTarget::Commit { sha } => {
            let sha = sha.trim();
            if !sha.bytes().all(|b| b.is_ascii_hexdigit()) || sha.len() < 4 {
                return Err(bad(format!("not a commit id: {sha}")));
            }
            let from = first_parent_or_empty(root, sha)?;
            range_diff(root, &args, &[from.as_str(), sha], path)
        }
        DiffTarget::Range { from, to } => {
            check_rev("revision", from)?;
            match to {
                Some(to) => {
                    check_rev("revision", to)?;
                    range_diff(root, &args, &[from.as_str(), to.as_str()], path)
                }
                None => range_diff(root, &args, &[from.as_str()], path),
            }
        }
    }
}

pub fn file_diff(
    root: &Path,
    target: &DiffTarget,
    path: &str,
    ignore_whitespace: bool,
) -> Result<FileDiff, RpcError> {
    let raw = raw_diff(root, target, path, ignore_whitespace)?;
    let mut p = parse(&raw.bytes, Some(MAX_LINES));
    for h in &mut p.hunks {
        if ignore_whitespace {
            h.id = format!("{WS_ID_PREFIX}{}", h.id);
        }
        if ignore_whitespace || raw.unmerged {
            h.complete = false;
        }
    }
    Ok(FileDiff {
        path: path.to_string(),
        old_path: raw.old_path,
        binary: p.binary,
        truncated: p.truncated,
        lfs: crate::lfs::hunks_are_pointers(&p.hunks),
        hunks: p.hunks,
    })
}

/// The current hunk `hunk` of a diff, ready for a patch; checks the id the
/// client saw and refuses anything that cannot be staged by hunk.
fn current_hunk(
    root: &Path,
    target: &DiffTarget,
    path: &str,
    hunk: u32,
    hunk_id: Option<&str>,
) -> Result<(Parsed, RawDiff), RpcError> {
    if hunk_id.is_some_and(|id| id.starts_with(WS_ID_PREFIX)) {
        return Err(bad("Turn off ignore-whitespace to stage or discard hunks."));
    }
    let raw = raw_diff(root, target, path, false)?;
    if raw.unmerged {
        return Err(bad(format!(
            "{path} has conflicts; resolve it (take a side or stage the whole file) first"
        )));
    }
    let p = parse(&raw.bytes, None);
    if p.binary {
        return Err(bad(format!("{path} is binary; stage the whole file")));
    }
    if p.multi_section {
        return Err(bad(format!(
            "{path} changed type (file and symlink); stage the whole file"
        )));
    }
    if p.header_only() && p.has_mode_change() {
        return Err(bad(format!(
            "only the file mode of {path} changed; stage the whole file"
        )));
    }
    let Some(h) = p.hunks.get(hunk as usize) else {
        return Err(match hunk_id {
            Some(_) => RpcError {
                code: ErrorCode::Conflict,
                message: STALE_DIFF.into(),
            },
            None => not_found(format!("no hunk {hunk} in {path}")),
        });
    };
    if hunk_id.is_some_and(|id| id != h.id) {
        return Err(RpcError {
            code: ErrorCode::Conflict,
            message: STALE_DIFF.into(),
        });
    }
    if !h.complete || p.raw_hunks[hunk as usize].is_none() {
        return Err(bad(format!(
            "hunk {hunk} of {path} is incomplete and cannot be staged"
        )));
    }
    Ok((p, raw))
}

fn apply(
    root: &Path,
    patch: &[u8],
    cached: bool,
    reverse: bool,
    recount: bool,
) -> Result<(), RpcError> {
    let mut c = git::cmd(root);
    c.args(["apply", "--whitespace=nowarn"]);
    if cached {
        c.arg("--cached");
    }
    if reverse {
        c.arg("-R");
    }
    if recount {
        c.arg("--recount");
    }
    c.arg("-");
    git::run_with_input(&mut c, Some(patch))?.into_result("apply")?;
    Ok(())
}

/// Stages hunk `hunk` of the unstaged diff, or with `reverse` unstages hunk
/// `hunk` of the staged diff.
pub fn stage_hunk(
    root: &Path,
    path: &str,
    hunk: u32,
    reverse: bool,
    hunk_id: Option<&str>,
) -> Result<(), RpcError> {
    check_rel_path(path)?;
    if !reverse && !is_tracked(root, path)? {
        if root.join(path).is_dir() {
            return Err(bad(format!(
                "{path} is a directory (probably a nested repository)"
            )));
        }
        // An untracked file is one all-added hunk; staging it adds the file.
        let (_, _) = current_hunk(root, &DiffTarget::Unstaged, path, hunk, hunk_id)?;
        git::run_ok(
            git::cmd(root).args(["add", "--"]).arg(git::lit(path)),
            "add",
        )?;
        return Ok(());
    }
    let target = if reverse {
        DiffTarget::Staged
    } else {
        DiffTarget::Unstaged
    };
    let (p, _) = current_hunk(root, &target, path, hunk, hunk_id)?;
    let patch = hunk_patch(&p, path, hunk as usize).expect("checked complete");
    apply(root, &patch, true, reverse, false)
}

/// Stages (or unstages when `reverse`) only the selected lines of one hunk.
pub fn stage_lines(
    root: &Path,
    path: &str,
    hunk: u32,
    lines: &[u32],
    reverse: bool,
    hunk_id: Option<&str>,
) -> Result<(), RpcError> {
    check_rel_path(path)?;
    let mut intent_added = false;
    if !reverse && !is_tracked(root, path)? {
        if root.join(path).is_dir() {
            return Err(bad(format!(
                "{path} is a directory (probably a nested repository)"
            )));
        }
        // Checks the id against the untracked view before touching the index.
        current_hunk(root, &DiffTarget::Unstaged, path, hunk, hunk_id)?;
        // An intent-to-add entry turns the file into an ordinary diff that
        // lines can be picked from.
        git::run_ok(
            git::cmd(root).args(["add", "-N", "--"]).arg(git::lit(path)),
            "add",
        )?;
        intent_added = true;
    }
    let result = (|| {
        let target = if reverse {
            DiffTarget::Staged
        } else {
            DiffTarget::Unstaged
        };
        let (p, _) = current_hunk(
            root,
            &target,
            path,
            hunk,
            if intent_added { None } else { hunk_id },
        )?;
        let keep = if reverse {
            Keep::Reverse
        } else {
            Keep::Forward
        };
        let patch = lines_patch(&p, path, hunk as usize, lines, keep)?;
        apply(root, &patch, true, reverse, true)
    })();
    if result.is_err() && intent_added {
        let _ = git::run(
            git::cmd(root)
                .args(["rm", "--cached", "-q", "--"])
                .arg(git::lit(path)),
        );
    }
    result
}

/// Throws away one hunk of the unstaged diff (or only `lines` of it) from
/// the work tree.
/// The patch creates its file; applied in reverse to the work tree it deletes
/// it. Such a file is only in the index because of `git add -N`.
fn creates_file(patch: &[u8]) -> bool {
    patch
        .split(|&b| b == b'\n')
        .take_while(|l| !l.starts_with(b"@@"))
        .any(|l| l == b"--- /dev/null")
}

pub fn discard_hunk(
    root: &Path,
    path: &str,
    hunk: u32,
    lines: Option<&[u32]>,
    hunk_id: Option<&str>,
) -> Result<(), RpcError> {
    check_rel_path(path)?;
    let (p, raw) = current_hunk(root, &DiffTarget::Unstaged, path, hunk, hunk_id)?;
    if raw.untracked {
        if lines.is_some() {
            return Err(bad(format!(
                "{path} is untracked; discard the whole file instead of single lines"
            )));
        }
        git::run_ok(
            git::cmd(root)
                .args(["clean", "-f", "-q", "--"])
                .arg(git::lit(path)),
            "clean",
        )?;
        return Ok(());
    }
    let (patch, recount) = match lines {
        Some(sel) => (
            lines_patch(&p, path, hunk as usize, sel, Keep::Reverse)?,
            true,
        ),
        None => (
            hunk_patch(&p, path, hunk as usize).expect("checked complete"),
            false,
        ),
    };
    apply(root, &patch, false, true, recount)?;
    if creates_file(&patch) {
        git::run_ok(
            git::cmd(root)
                .args(["rm", "--cached", "-q", "--"])
                .arg(git::lit(path)),
            "rm",
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    include!("lines_patch_test.rs");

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
        assert!(!p.binary && !p.truncated && !p.multi_section);
        assert_eq!(p.hunks.len(), 2);
        let h = &p.hunks[0];
        assert_eq!(
            (h.old_start, h.old_lines, h.new_start, h.new_lines),
            (1, 3, 1, 4)
        );
        assert_eq!(h.header, "@@ -1,3 +1,4 @@ fn main");
        assert!(h.complete);
        assert_eq!(h.id.len(), 12);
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
        assert_ne!(h.id, h2.id);
        assert!(p.raw_hunks.iter().all(Option::is_some));
        assert!(p.header.starts_with(b"diff --git"));
        assert!(p.header.ends_with(b"+++ b/f.txt\n"));
    }

    #[test]
    fn hunk_ids_are_stable_and_content_based() {
        let a = parse(SAMPLE, Some(MAX_LINES));
        let b = parse(SAMPLE, None);
        assert_eq!(
            a.hunks[0].id, b.hunks[0].id,
            "display and staging views agree"
        );
        let changed = String::from_utf8_lossy(SAMPLE).replace("TWO", "TWo");
        let c = parse(changed.as_bytes(), None);
        assert_ne!(a.hunks[0].id, c.hunks[0].id);
        assert_eq!(a.hunks[1].id, c.hunks[1].id);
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
        assert!(p.raw_hunks[0].as_ref().unwrap().ends_with(b"+b\r\n"));
    }

    #[test]
    fn binary_is_flagged() {
        let data = b"diff --git a/i.png b/i.png\nindex 1..2 100644\nBinary files a/i.png and b/i.png differ\n";
        let p = parse(data, None);
        assert!(p.binary);
        assert!(p.hunks.is_empty());
    }

    #[test]
    fn type_change_sections_are_shown_but_not_stageable() {
        let data = b"diff --git a/l b/l\ndeleted file mode 100644\n--- a/l\n+++ /dev/null\n@@ -1 +0,0 @@\n-text\ndiff --git a/l b/l\nnew file mode 120000\n--- /dev/null\n+++ b/l\n@@ -0,0 +1 @@\n+target\n\\ No newline at end of file\n";
        let p = parse(data, Some(MAX_LINES));
        assert!(p.multi_section);
        assert_eq!(p.hunks.len(), 2);
        assert!(p.hunks.iter().all(|h| !h.complete));
        assert!(hunk_patch(&p, "l", 0).is_none());
    }

    #[test]
    fn cuts_huge_lines_and_huge_totals() {
        let long = "x".repeat(MAX_LINE_BYTES * 3);
        let data = format!("diff --git a/m b/m\n--- a/m\n+++ b/m\n@@ -1 +1 @@\n-old\n+{long}\n");
        let p = parse(data.as_bytes(), Some(MAX_LINES));
        assert!(p.truncated);
        let text = &p.hunks[0].lines[1].text;
        assert!(text.len() <= MAX_LINE_BYTES + 3 && text.ends_with('…'));
        assert!(
            p.hunks[0].complete,
            "a hunk with a cut line can still be staged"
        );
        let full = parse(data.as_bytes(), None);
        assert!(!full.truncated);
        assert_eq!(full.hunks[0].lines[1].text.len(), long.len());
        assert_eq!(full.hunks[0].id, p.hunks[0].id);

        let wide = "한".repeat(MAX_LINE_BYTES);
        let data = format!("diff --git a/m b/m\n--- a/m\n+++ b/m\n@@ -0,0 +1 @@\n+{wide}\n");
        let p = parse(data.as_bytes(), Some(MAX_LINES));
        assert!(p.hunks[0].lines[0].text.ends_with('…'));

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
        assert!(!p.hunks[0].complete);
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
        assert!(!p.hunks[0].complete);
        assert!(p.raw_hunks[0].is_none(), "a cut hunk must not be stageable");
        let full = parse(&data, None);
        assert!(!full.truncated);
        assert_eq!(full.hunks[0].lines.len(), 6000);
    }

    #[test]
    fn hunk_patch_drops_mode_lines_and_keeps_new_file_headers() {
        let p = parse(SAMPLE, None);
        let patch = String::from_utf8(hunk_patch(&p, "f.txt", 1).unwrap()).unwrap();
        assert!(patch.starts_with("diff --git a/f.txt b/f.txt\nindex"));
        assert!(patch
            .contains("@@ -10,2 +11,2 @@\n ten\n-eleven\n\\ No newline at end of file\n+eleven\n"));
        assert!(!patch.contains("@@ -1,3"));
        assert!(hunk_patch(&p, "f.txt", 2).is_none());

        let chmod = b"diff --git a/s b/s\nold mode 100644\nnew mode 100755\nindex 1..2\n--- a/s\n+++ b/s\n@@ -1 +1 @@\n-a\n+b\n";
        let p = parse(chmod, None);
        assert!(p.has_mode_change());
        let patch = String::from_utf8(hunk_patch(&p, "s", 0).unwrap()).unwrap();
        assert!(!patch.contains("mode"), "{patch}");

        let only_mode = b"diff --git a/s b/s\nold mode 100644\nnew mode 100755\n";
        let p = parse(only_mode, None);
        assert!(p.header_only() && p.has_mode_change());

        let new_file = b"diff --git a/n b/n\nnew file mode 100755\nindex 0..1\n--- /dev/null\n+++ b/n\n@@ -0,0 +1 @@\n+x\n";
        let p = parse(new_file, None);
        let patch = String::from_utf8(hunk_patch(&p, "n", 0).unwrap()).unwrap();
        assert!(patch.contains("new file mode 100755"));
    }

    #[test]
    fn rename_patch_header_names_only_the_new_path() {
        let data = b"diff --git a/old b/new\nsimilarity index 90%\nrename from old\nrename to new\nindex 1..2 100644\n--- a/old\n+++ b/new\n@@ -1 +1 @@\n-a\n+b\n";
        let p = parse(data, None);
        let patch = String::from_utf8(hunk_patch(&p, "new", 0).unwrap()).unwrap();
        assert!(
            patch.starts_with("diff --git a/new b/new\n--- a/new\n+++ b/new\n@@"),
            "{patch}"
        );
        assert!(!patch.contains("rename"));
        assert_eq!(quote_path("a/", "tab\there"), "\"a/tab\\there\"");
        assert_eq!(quote_path("a/", "plain 한"), "a/plain 한");
    }

    #[test]
    fn lines_patch_forward_and_reverse() {
        let p = parse(SAMPLE, None);
        // lines of hunk 0: 0 ' one', 1 '-two', 2 '+TWO', 3 '+two and a half', 4 ' three'
        let fwd =
            String::from_utf8(lines_patch(&p, "f.txt", 0, &[2], Keep::Forward).unwrap()).unwrap();
        // unselected '-two' stays as context; unselected '+two and a half' is dropped
        assert!(
            fwd.ends_with("@@ -1,3 +1,4 @@\n one\n two\n+TWO\n three\n"),
            "{fwd}"
        );
        let rev =
            String::from_utf8(lines_patch(&p, "f.txt", 0, &[1], Keep::Reverse).unwrap()).unwrap();
        // unselected additions become context, unselected removals vanish
        assert!(
            rev.ends_with("@@ -1,5 +1,4 @@\n one\n-two\n TWO\n two and a half\n three\n"),
            "{rev}"
        );
        assert_eq!(
            lines_patch(&p, "f.txt", 0, &[0, 4], Keep::Forward)
                .unwrap_err()
                .code,
            ErrorCode::BadRequest
        );
        // a line that is no longer the last one gets its newline
        let only_add =
            String::from_utf8(lines_patch(&p, "f.txt", 1, &[3], Keep::Forward).unwrap()).unwrap();
        assert!(
            only_add.ends_with(" ten\n-eleven\n\\ No newline at end of file\n+eleven\n+eleven\n"),
            "{only_add}"
        );
        let only_rm =
            String::from_utf8(lines_patch(&p, "f.txt", 1, &[1], Keep::Forward).unwrap()).unwrap();
        assert!(
            only_rm.ends_with(" ten\n-eleven\n\\ No newline at end of file\n"),
            "{only_rm}"
        );
    }

    #[test]
    fn path_and_rev_checks() {
        for bad in [
            "",
            "/etc/passwd",
            "../x",
            "a/../../x",
            "a\\..\\x",
            "bad\u{FFFD}name",
        ] {
            assert!(check_rel_path(bad).is_err(), "{bad}");
        }
        for ok in [
            "a",
            "dir/a b.txt",
            "한글/파일",
            ".hidden",
            "a..b",
            "1:notes.txt",
        ] {
            assert!(check_rel_path(ok).is_ok(), "{ok}");
        }
        // a colon is an ordinary character on the Linux server
        if !cfg!(windows) {
            assert!(check_rel_path("a:b/c").is_ok());
        }
        if cfg!(windows) {
            assert!(check_rel_path("C:\\x").is_err());
        }
        assert!(check_rev("rev", "-x").is_err());
        assert!(check_rev("rev", "a b").is_err());
        assert!(check_rev("rev", "").is_err());
        assert!(check_rev("rev", "HEAD~2").is_ok());
        assert!(check_rev("rev", "origin/main").is_ok());
    }
}
