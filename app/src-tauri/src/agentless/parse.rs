//! Pure parsers and patch builders for git's output. These mirror the
//! functions of the same names in `crates/server` (`status.rs`, `diff.rs`,
//! `repo.rs`, `inspect.rs`, `ops.rs`), so agentless answers match what
//! `ratatosk serve` sends; keep them in step when those change.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use ratatosk_graph_core::stable_hash;
use ratatosk_protocol::{
    BlameLine, ChangeKind, DiffLine, ErrorCode, FileChange, HistoryEntry, Hunk, LineKind, RpcError,
    SubmoduleStatus,
};

/// A `FileChange` without counts.
pub fn file_change(path: String, old_path: Option<String>, kind: ChangeKind) -> FileChange {
    FileChange {
        path,
        old_path,
        kind,
        added: None,
        removed: None,
        lfs: false,
        submodule: None,
    }
}

// ───────────────────────── status (status.rs) ─────────────────────────

#[derive(Debug, Default, PartialEq)]
pub struct Porcelain {
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub staged: Vec<FileChange>,
    pub unstaged: Vec<FileChange>,
}

fn kind_of(c: u8) -> Option<ChangeKind> {
    Some(match c {
        b'M' => ChangeKind::Modified,
        b'T' => ChangeKind::TypeChanged,
        b'A' => ChangeKind::Added,
        b'D' => ChangeKind::Deleted,
        b'R' => ChangeKind::Renamed,
        b'C' => ChangeKind::Copied,
        b'U' => ChangeKind::Conflicted,
        _ => return None,
    })
}

fn lossy(b: &[u8]) -> String {
    String::from_utf8_lossy(b).into_owned()
}

fn change(path: &[u8], old: Option<&[u8]>, kind: ChangeKind) -> FileChange {
    file_change(lossy(path), old.map(lossy), kind)
}

/// The `sub` field of a porcelain v2 record: `N...` for a file, `S<c><m><u>`
/// for a submodule (commit changed, tracked changes, untracked files).
pub fn porcelain_sub_state(sub: &[u8]) -> Option<SubmoduleStatus> {
    match sub {
        [b'S', c, m, u] => Some(if *c == b'C' {
            SubmoduleStatus::OutOfDate
        } else if *m == b'M' || *u == b'U' {
            SubmoduleStatus::Modified
        } else {
            SubmoduleStatus::Clean
        }),
        _ => None,
    }
}

/// Marks a submodule path with the state of its `sub` field.
fn with_sub(mut f: FileChange, sub: &[u8]) -> FileChange {
    f.submodule = porcelain_sub_state(sub);
    f
}

/// Splits off the first `n` space-separated fields; the rest (a path, which may
/// itself contain spaces) is returned whole.
fn fields(rec: &[u8], n: usize) -> Option<(Vec<&[u8]>, &[u8])> {
    let mut out = Vec::with_capacity(n);
    let mut rest = rec;
    for _ in 0..n {
        let sp = rest.iter().position(|&b| b == b' ')?;
        out.push(&rest[..sp]);
        rest = &rest[sp + 1..];
    }
    Some((out, rest))
}

pub fn parse_porcelain(data: &[u8]) -> Porcelain {
    let mut st = Porcelain::default();
    let mut recs = data.split(|&b| b == 0);
    while let Some(rec) = recs.next() {
        if rec.is_empty() {
            continue;
        }
        match rec[0] {
            b'#' => {
                let line = String::from_utf8_lossy(rec);
                if let Some(v) = line.strip_prefix("# branch.head ") {
                    st.branch = (v != "(detached)").then(|| v.to_string());
                } else if let Some(v) = line.strip_prefix("# branch.upstream ") {
                    st.upstream = Some(v.to_string());
                } else if let Some(v) = line.strip_prefix("# branch.ab ") {
                    for part in v.split(' ') {
                        if let Some(a) = part.strip_prefix('+') {
                            st.ahead = a.parse().unwrap_or(0);
                        } else if let Some(b) = part.strip_prefix('-') {
                            st.behind = b.parse().unwrap_or(0);
                        }
                    }
                }
            }
            b'1' => {
                // 1 XY sub mH mI mW hH hI path
                let Some((f, path)) = fields(rec, 8) else {
                    continue;
                };
                let xy = f[1];
                if xy.len() != 2 {
                    continue;
                }
                if let Some(k) = kind_of(xy[0]) {
                    st.staged.push(with_sub(change(path, None, k), f[2]));
                }
                if let Some(k) = kind_of(xy[1]) {
                    st.unstaged.push(with_sub(change(path, None, k), f[2]));
                }
            }
            b'2' => {
                // 2 XY sub mH mI mW hH hI Xscore path NUL origPath
                let Some((f, path)) = fields(rec, 9) else {
                    continue;
                };
                let orig = recs.next().unwrap_or_default();
                let xy = f[1];
                if xy.len() != 2 {
                    continue;
                }
                let moved = |c: u8| matches!(c, b'R' | b'C');
                if let Some(k) = kind_of(xy[0]) {
                    st.staged.push(with_sub(
                        change(path, moved(xy[0]).then_some(orig), k),
                        f[2],
                    ));
                }
                if let Some(k) = kind_of(xy[1]) {
                    st.unstaged.push(with_sub(
                        change(path, moved(xy[1]).then_some(orig), k),
                        f[2],
                    ));
                }
            }
            b'u' => {
                // u XY sub m1 m2 m3 mW h1 h2 h3 path
                let Some((f, path)) = fields(rec, 10) else {
                    continue;
                };
                st.unstaged
                    .push(with_sub(change(path, None, ChangeKind::Conflicted), f[2]));
            }
            b'?' if rec.len() > 2 => {
                st.unstaged
                    .push(change(&rec[2..], None, ChangeKind::Untracked));
            }
            _ => {} // '!' ignored entries are not requested
        }
    }
    st
}

/// `git diff --numstat -z` → path → (added, removed); `None` counts for binary.
pub fn parse_numstat(data: &[u8]) -> HashMap<String, (Option<u32>, Option<u32>)> {
    let mut map = HashMap::new();
    let mut recs = data.split(|&b| b == 0);
    while let Some(rec) = recs.next() {
        if rec.is_empty() {
            continue;
        }
        let mut parts = rec.splitn(3, |&b| b == b'\t');
        let (Some(a), Some(r), Some(path)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        let num = |b: &[u8]| {
            std::str::from_utf8(b)
                .ok()
                .and_then(|s| s.parse::<u32>().ok())
        };
        let path = if path.is_empty() {
            // rename/copy: the old and new paths follow as separate records
            let _old = recs.next();
            recs.next().unwrap_or_default()
        } else {
            path
        };
        map.insert(lossy(path), (num(a), num(r)));
    }
    map
}

/// A `merge --squash` not committed yet (same rule as `status::squash_pending` in the server).
pub fn squash_pending(markers: &str) -> bool {
    operation(markers).is_none() && markers.lines().any(|l| l.trim() == "SQUASH_MSG")
}

/// In-progress operation from the marker names the loop found in the git dir
/// (same precedence as `status::operation` in the server).
pub fn operation(markers: &str) -> Option<String> {
    let has = |m: &str| markers.lines().any(|l| l.trim() == m);
    let op = if has("rebase-merge") || has("rebase-apply/rebasing") {
        "rebase"
    } else if has("rebase-apply/applying") {
        "am"
    } else if has("rebase-apply") {
        "rebase"
    } else if has("MERGE_HEAD") {
        "merge"
    } else if has("CHERRY_PICK_HEAD") {
        "cherry-pick"
    } else if has("REVERT_HEAD") {
        "revert"
    } else if has("BISECT_LOG") {
        "bisect"
    } else {
        return None;
    };
    Some(op.to_string())
}

// ───────────────────────── diffs (diff.rs) ─────────────────────────

/// Diffs longer than this many lines are cut off (`truncated = true`).
pub const MAX_LINES: usize = 5000;
/// A single line longer than this (minified code, data files) is cut for display.
pub const MAX_LINE_BYTES: usize = 4000;
/// Total text kept for display, far below the frame limit.
pub const MAX_BYTES: usize = 8 * 1024 * 1024;

/// Hunk ids of a whitespace-ignoring diff start with this; such hunks do not
/// match the file and can never be staged.
pub const WS_ID_PREFIX: &str = "w-";

pub const STALE_DIFF: &str = "The diff changed; refresh and try again.";

pub fn bad(message: impl Into<String>) -> RpcError {
    RpcError {
        code: ErrorCode::BadRequest,
        message: message.into(),
    }
}

pub fn not_found(message: impl Into<String>) -> RpcError {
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
    pub fn header_only(&self) -> bool {
        self.hunks.is_empty() && !self.binary
    }

    pub fn has_mode_change(&self) -> bool {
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

/// `git diff --name-status -z -M` → new path → old path for renames/copies.
pub fn parse_renames(data: &[u8]) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let mut recs = data.split(|&b| b == 0);
    while let Some(status) = recs.next() {
        if status.is_empty() {
            continue;
        }
        if matches!(status[0], b'R' | b'C') {
            let old = recs.next().unwrap_or_default();
            let new = recs.next().unwrap_or_default();
            map.insert(lossy(new), lossy(old));
        } else {
            recs.next();
        }
    }
    map
}

// ───────────────────────── commits (repo.rs) ─────────────────────────

/// `git diff-tree --raw --numstat -z` output → file list.
pub fn parse_raw_numstat(data: &[u8]) -> Vec<FileChange> {
    let mut files: Vec<FileChange> = Vec::new();
    let mut at: HashMap<String, usize> = HashMap::new();
    let mut recs = data.split(|&b| b == 0).peekable();
    let lossy = |b: &[u8]| String::from_utf8_lossy(b).into_owned();
    while let Some(rec) = recs.next() {
        if rec.is_empty() {
            continue;
        }
        if rec[0] == b':' {
            // ":100644 100644 <old> <new> M" then path(s)
            let status = rec.rsplit(|&b| b == b' ').next().unwrap_or_default();
            let kind = match status.first() {
                Some(b'A') => ChangeKind::Added,
                Some(b'D') => ChangeKind::Deleted,
                Some(b'R') => ChangeKind::Renamed,
                Some(b'C') => ChangeKind::Copied,
                Some(b'T') => ChangeKind::TypeChanged,
                Some(b'U') => ChangeKind::Conflicted,
                _ => ChangeKind::Modified,
            };
            let (path, old_path) = if matches!(kind, ChangeKind::Renamed | ChangeKind::Copied) {
                let old = lossy(recs.next().unwrap_or_default());
                (lossy(recs.next().unwrap_or_default()), Some(old))
            } else {
                (lossy(recs.next().unwrap_or_default()), None)
            };
            at.insert(path.clone(), files.len());
            files.push(file_change(path, old_path, kind));
        } else {
            let mut parts = rec.splitn(3, |&b| b == b'\t');
            let (Some(a), Some(r), Some(p)) = (parts.next(), parts.next(), parts.next()) else {
                continue;
            };
            let path = if p.is_empty() {
                let _old = recs.next();
                lossy(recs.next().unwrap_or_default())
            } else {
                lossy(p)
            };
            let num = |b: &[u8]| {
                std::str::from_utf8(b)
                    .ok()
                    .and_then(|s| s.parse::<u32>().ok())
            };
            if let Some(&i) = at.get(&path) {
                files[i].added = num(a);
                files[i].removed = num(r);
            }
        }
    }
    files
}

// ───────────────────────── inspect.rs, ops.rs ─────────────────────────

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

/// Last meaningful line of an op's output, for the `Done` summary.
pub fn summary(out: &[u8], err: &[u8]) -> Option<String> {
    let pick = |b: &[u8]| {
        String::from_utf8_lossy(b)
            .lines()
            .map(str::trim)
            .rfind(|l| !l.is_empty())
            .map(str::to_string)
    };
    pick(out).or_else(|| pick(err))
}

/// A URL for clone/remote commands: never an option, no control characters.
pub fn check_url(url: &str) -> Result<(), RpcError> {
    if url.trim().is_empty() || url.starts_with('-') || url.chars().any(char::is_control) {
        return Err(bad(format!("invalid URL: {url:?}")));
    }
    Ok(())
}

/// The patch creates its file; applied in reverse to the work tree it deletes
/// it. Such a file is only in the index because of `git add -N`.
pub fn creates_file(patch: &[u8]) -> bool {
    patch
        .split(|&b| b == b'\n')
        .take_while(|l| !l.starts_with(b"@@"))
        .any(|l| l == b"--- /dev/null")
}

#[cfg(test)]
mod tests {
    use super::*;

    include!("../../../../crates/server/src/lines_patch_test.rs");
}
