//! Guided `git bisect`: start, mark, reset, and the state read back for `Status`.
//!
//! The state is read from the files git itself keeps (`BISECT_*`, `refs/bisect/*`),
//! so a bisect started in a terminal shows up the same way. The parsing is pure and
//! shared with agentless mode, which gets the same text over `sh`.
//!
//! Nothing here is journaled for undo: `git bisect reset` is the way back.

use std::path::Path;

use ratatosk_protocol::{BisectMarkKind, BisectState, ErrorCode, RpcError, BISECT_CANDIDATES_MAX};

use crate::diff::check_rev;
use crate::git::{self, Output};
use crate::status;

/// Tail of `BISECT_LOG` that is read; its last lines hold the verdict.
const MAX_LOG: usize = 1024 * 1024;

/// The text git keeps about a bisect, as read by the server or the agentless loop.
#[derive(Default)]
pub struct Raw<'a> {
    pub start: &'a str,
    pub terms: &'a str,
    pub log: &'a str,
    /// `<sha> <refname>` lines of `refs/bisect`.
    pub refs: &'a str,
    pub head: &'a str,
}

fn is_sha(s: &str) -> bool {
    matches!(s.len(), 40 | 64) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// The words for (bad, good): `git bisect start --term-new` can rename them.
/// Anything that could be read as an option or a path falls back to the default.
pub fn terms(text: &str) -> (String, String) {
    let ok = |s: &&str| {
        !s.starts_with('-')
            && !s.is_empty()
            && s.len() <= 40
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    };
    let mut lines = text.lines().map(str::trim);
    let bad = lines.next().filter(ok).unwrap_or("bad");
    let good = lines.next().filter(ok).unwrap_or("good");
    (bad.to_string(), good.to_string())
}

/// The sha in a `# … commit: [<sha>] subject` line starting with `prefix`.
fn logged_sha<'a>(line: &'a str, prefix: &str) -> Option<&'a str> {
    let rest = line.strip_prefix(prefix)?;
    let sha = &rest[..rest.find(']')?];
    is_sha(sha).then_some(sha)
}

/// Everything but the counts (see [`parse_vars`]).
pub fn parse(raw: &Raw) -> BisectState {
    let (bad_term, good_term) = terms(raw.terms);
    let mut s = BisectState::default();
    let good_prefix = format!("refs/bisect/{good_term}-");
    for line in raw.refs.lines() {
        let Some((sha, name)) = line.trim().split_once(' ') else {
            continue;
        };
        if !is_sha(sha) {
            continue;
        }
        if name.strip_prefix("refs/bisect/") == Some(bad_term.as_str()) {
            s.bad = Some(sha.to_string());
        } else if name.starts_with(&good_prefix) {
            s.good.push(sha.to_string());
        } else if name.starts_with("refs/bisect/skip-") {
            s.skipped.push(sha.to_string());
        }
    }
    let head = raw.head.trim();
    s.current = is_sha(head).then(|| head.to_string());
    let start = raw.start.trim();
    s.original =
        (!start.is_empty() && !start.chars().any(char::is_control)).then(|| start.to_string());

    // newer gits quote the term ("first 'bad' commit"), older ones don't
    let forms = |lead: &str| {
        [
            format!("# {lead} {bad_term} commit: ["),
            format!("# {lead} '{bad_term}' commit: ["),
        ]
    };
    let (first, possible) = (forms("first"), forms("possible first"));
    let verdict = |line, forms: &[String; 2]| forms.iter().find_map(|f| logged_sha(line, f));
    let mut found = None;
    for line in raw.log.lines() {
        if let Some(sha) = verdict(line, &first) {
            found = Some(sha);
        } else if let Some(sha) = verdict(line, &possible) {
            s.suspects.push(sha.to_string());
        } else if !line.starts_with('#') {
            // a later command: what was concluded before it no longer holds
            found = None;
            s.suspects.clear();
        }
    }
    s.first_bad = found
        .filter(|f| s.bad.as_deref() == Some(*f))
        .map(str::to_string);
    s
}

/// Whether git can say how much is left: both ends are known and it is not over.
pub fn wants_counts(s: &BisectState) -> bool {
    s.bad.is_some() && !s.good.is_empty() && s.first_bad.is_none() && s.suspects.is_empty()
}

/// `git rev-list --bisect-vars`: the numbers behind git's own
/// "N revisions left to test after this (roughly M steps)".
pub fn parse_vars(text: &str) -> (Option<u32>, Option<u32>) {
    let get = |key: &str| {
        text.lines()
            .find_map(|l| l.trim().strip_prefix(key)?.strip_prefix('='))
            .and_then(|v| v.parse::<u32>().ok())
    };
    (get("bisect_nr"), get("bisect_steps"))
}

/// Whether the range `--bisect-vars` counted is small enough to list.
pub fn wants_candidates(vars: &str) -> bool {
    vars.lines()
        .find_map(|l| l.trim().strip_prefix("bisect_all="))
        .and_then(|v| v.parse::<u32>().ok())
        .is_some_and(|n| n > 0 && n <= BISECT_CANDIDATES_MAX)
}

/// The ids of a `git rev-list` listing.
pub fn parse_candidates(text: &str) -> Vec<String> {
    text.lines()
        .map(str::trim)
        .filter(|l| is_sha(l))
        .map(str::to_string)
        .collect()
}

// ───────────── errors, shared with agentless mode ─────────────

fn refuse(message: impl Into<String>) -> RpcError {
    RpcError {
        code: ErrorCode::BadRequest,
        message: message.into(),
    }
}

/// The app recognizes this text and offers Stash.
pub fn dirty_error() -> RpcError {
    refuse("uncommitted changes: commit or stash them before bisecting")
}

/// The app recognizes "older than the bad commit".
pub fn order_error() -> RpcError {
    refuse("the good commit must be older than the bad commit")
}

pub fn not_bisecting() -> RpcError {
    refuse("no bisect in progress")
}

pub fn busy_error(op: &str) -> RpcError {
    RpcError {
        code: ErrorCode::Conflict,
        message: format!("finish the {op} in progress first"),
    }
}

/// The git word for a mark.
pub fn mark_word(mark: BisectMarkKind, terms_text: &str) -> String {
    let (bad, good) = terms(terms_text);
    match mark {
        BisectMarkKind::Good => good,
        BisectMarkKind::Bad => bad,
        BisectMarkKind::Skip => "skip".into(),
    }
}

// ───────────── server ─────────────

fn read_tail(path: &Path) -> String {
    let data = std::fs::read(path).unwrap_or_default();
    String::from_utf8_lossy(&data[data.len().saturating_sub(MAX_LOG)..]).into_owned()
}

fn text(root: &Path, args: &[&str]) -> String {
    git::run(git::read_cmd(root).args(args))
        .ok()
        .filter(Output::ok)
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default()
}

/// The bisect in progress, if any. Never fails: `Status` must still answer.
pub fn state(root: &Path, git_dir: &Path) -> Option<BisectState> {
    if !git_dir.join("BISECT_LOG").exists() {
        return None;
    }
    let (start, terms, log) = (
        read_tail(&git_dir.join("BISECT_START")),
        read_tail(&git_dir.join("BISECT_TERMS")),
        read_tail(&git_dir.join("BISECT_LOG")),
    );
    let refs = text(
        root,
        &[
            "for-each-ref",
            "--format=%(objectname) %(refname)",
            "refs/bisect",
        ],
    );
    let head = text(root, &["rev-parse", "-q", "--verify", "HEAD"]);
    let mut s = parse(&Raw {
        start: &start,
        terms: &terms,
        log: &log,
        refs: &refs,
        head: &head,
    });
    if wants_counts(&s) {
        let mut args = vec!["rev-list", "--bisect-vars"];
        args.extend(s.bad.as_deref());
        args.push("--not");
        args.extend(s.good.iter().map(String::as_str));
        args.push("--");
        let vars = text(root, &args);
        (s.remaining, s.steps) = parse_vars(&vars);
        if wants_candidates(&vars) {
            args.remove(1); // --bisect-vars
            let list = parse_candidates(&text(root, &args));
            s.candidates = (!list.is_empty()).then_some(list);
        }
    }
    Some(s)
}

fn commit_of(root: &Path, rev: &str) -> Result<String, RpcError> {
    check_rev("commit", rev)?;
    let spec = format!("{rev}^{{commit}}");
    let out = git::run_ok(
        git::read_cmd(root).args(["rev-parse", "-q", "--verify", &spec]),
        "rev-parse",
    )?;
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn is_ancestor(root: &Path, a: &str, b: &str) -> Result<bool, RpcError> {
    Ok(git::run(git::read_cmd(root).args(["merge-base", "--is-ancestor", a, b]))?.ok())
}

/// Tracked changes, staged or not. Untracked files are left alone.
fn require_clean(root: &Path) -> Result<(), RpcError> {
    let out = git::run_ok(
        git::read_cmd(root).args([
            "status",
            "--porcelain",
            "-z",
            "--untracked-files=no",
            "--ignore-submodules=dirty",
        ]),
        "status",
    )?;
    if out.stdout.is_empty() {
        Ok(())
    } else {
        Err(dirty_error())
    }
}

fn bisect_cmd(root: &Path, args: &[&str]) -> Result<Output, RpcError> {
    git::run(git::cmd(root).arg("bisect").args(args))
}

pub fn start(
    root: &Path,
    git_dir: &Path,
    bad: Option<&str>,
    good: &[String],
) -> Result<Option<String>, RpcError> {
    if let Some(op) = status::operation(git_dir) {
        return Err(busy_error(&op));
    }
    if bad.is_none() && good.is_empty() {
        return Err(refuse("name a bad or a good commit to start with"));
    }
    let bad = bad.map(|r| commit_of(root, r)).transpose()?;
    let good = good
        .iter()
        .map(|r| commit_of(root, r))
        .collect::<Result<Vec<_>, _>>()?;
    if let Some(b) = &bad {
        for g in &good {
            if is_ancestor(root, b, g)? {
                return Err(order_error());
            }
        }
    }
    require_clean(root)?;
    let mut args = vec!["start"];
    if let Some(b) = &bad {
        args.push(b);
        args.extend(good.iter().map(String::as_str));
    }
    args.push("--");
    let mut out = bisect_cmd(root, &args)?;
    if out.ok() && bad.is_none() {
        let mut args = vec!["good"];
        args.extend(good.iter().map(String::as_str));
        out = bisect_cmd(root, &args)?;
    }
    if !out.ok() {
        // leave nothing half started (an untracked file in the way, say)
        let _ = bisect_cmd(root, &["reset"]);
        return Err(git::git_failed("bisect", &out));
    }
    Ok(None)
}

pub fn mark(
    root: &Path,
    git_dir: &Path,
    mark: BisectMarkKind,
    sha: Option<&str>,
) -> Result<Option<String>, RpcError> {
    let before = state(root, git_dir).ok_or_else(not_bisecting)?;
    let sha = commit_of(root, sha.unwrap_or("HEAD"))?;
    match mark {
        BisectMarkKind::Good => {
            if let Some(b) = &before.bad {
                if is_ancestor(root, b, &sha)? {
                    return Err(order_error());
                }
            }
        }
        BisectMarkKind::Bad => {
            for g in &before.good {
                if is_ancestor(root, &sha, g)? {
                    return Err(order_error());
                }
            }
        }
        BisectMarkKind::Skip => {}
    }
    // Until both ends are known HEAD is still the user's own checkout, and the
    // mark that completes them moves it: refuse first, so nothing is half done.
    if before.bad.is_none() || before.good.is_empty() {
        require_clean(root)?;
    }
    let word = mark_word(mark, &read_tail(&git_dir.join("BISECT_TERMS")));
    let out = bisect_cmd(root, &[&word, &sha])?;
    // "only skipped commits left" exits non-zero but is an answer, not a failure
    if !out.ok() && state(root, git_dir).is_none_or(|s| s.suspects.is_empty()) {
        return Err(git::git_failed("bisect", &out));
    }
    Ok(None)
}

/// `git bisect next`, for a mark git recorded but could not check out.
pub fn next(root: &Path, git_dir: &Path) -> Result<Option<String>, RpcError> {
    if !git_dir.join("BISECT_LOG").exists() {
        return Err(not_bisecting());
    }
    let out = bisect_cmd(root, &["next"])?;
    if !out.ok() && state(root, git_dir).is_none_or(|s| s.suspects.is_empty()) {
        return Err(git::git_failed("bisect", &out));
    }
    Ok(None)
}

pub fn reset(root: &Path, git_dir: &Path) -> Result<Option<String>, RpcError> {
    if !git_dir.join("BISECT_LOG").exists() {
        return Err(not_bisecting());
    }
    let out = bisect_cmd(root, &["reset"])?;
    if !out.ok() {
        return Err(git::git_failed("bisect reset", &out));
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    #[test]
    fn reads_refs_custom_terms_and_the_verdict() {
        let refs = format!("{A} refs/bisect/new\n{B} refs/bisect/old-{B}\nx refs/bisect/skip-x\n");
        let log = format!("git bisect start\n# first 'new' commit: [{A}] break it\n");
        let s = parse(&Raw {
            start: "main\n",
            terms: "new\nold\n",
            log: &log,
            refs: &refs,
            head: B,
        });
        assert_eq!(s.bad.as_deref(), Some(A));
        assert_eq!(s.good, vec![B.to_string()]);
        assert!(s.skipped.is_empty());
        assert_eq!(s.first_bad.as_deref(), Some(A));
        assert_eq!(s.original.as_deref(), Some("main"));
    }

    #[test]
    fn a_later_command_drops_an_old_verdict_and_bad_terms_are_ignored() {
        let log = format!("# first bad commit: [{A}] x\ngit bisect good {B}\n# bad: [{A}] x\n");
        let refs = format!("{A} refs/bisect/bad\n");
        let s = parse(&Raw {
            log: &log,
            refs: &refs,
            ..Raw::default()
        });
        assert_eq!(s.first_bad, None);
        assert_eq!(terms("--exec=x\n../y"), ("bad".into(), "good".into()));
        assert_eq!(
            parse_vars("bisect_rev='x'\nbisect_nr=3\nbisect_steps=2\n"),
            (Some(3), Some(2))
        );
    }
}
