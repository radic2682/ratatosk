//! Reflog (`Request::Reflog`): the entry type, plus the ref check and output parser shared by
//! `ratatosk serve` and agentless mode, so both answer alike.

use serde::{Deserialize, Serialize};

/// Entries returned by `Reflog` at most.
pub const MAX_REFLOG: u32 = 2000;

/// Bytes of `git rev-list` output read while looking for unreachable commits (about 100k).
/// Entries whose commit lies beyond the cut are reported as reachable.
pub const MAX_REFLOG_LOST: usize = 4 * 1024 * 1024;

/// The `git log -g` format [`parse_reflog`] reads; run with `-z --date=unix`.
pub const REFLOG_FORMAT: &str = "--format=%H%x1f%gd%x1f%gs";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ReflogEntry {
    pub sha: String,
    /// `HEAD@{3}`, `main@{0}`: the position in the reflog, newest = 0.
    pub selector: String,
    /// What git did: commit, amend, checkout, reset, rebase, merge, pull, cherry-pick,
    /// revert, branch, clone... (lower case; empty when git wrote no action).
    pub action: String,
    /// The rest of the reflog subject.
    pub message: String,
    /// When the ref moved (unix seconds), not when the commit was made.
    pub date: i64,
    /// Reachable from HEAD, a branch, a remote branch or a tag, so the graph shows it.
    pub reachable: bool,
}

/// The full ref name for a `Reflog` request: `HEAD` (also for `None`), a `refs/…` name as
/// given, anything else a local branch. `None` when it is not a ref name (an option, a
/// revision expression, a glob).
pub fn reflog_ref(reference: Option<&str>) -> Option<String> {
    let name = reference.unwrap_or("HEAD");
    let bad = name.is_empty()
        || name.starts_with(['-', '/'])
        || name.ends_with(['/', '.'])
        || name.contains("..")
        || name.contains("@{")
        || name
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || "~^:?*[\\".contains(c));
    if bad {
        None
    } else if name == "HEAD" || name.starts_with("refs/") {
        Some(name.to_string())
    } else {
        Some(format!("refs/heads/{name}"))
    }
}

/// `commit (amend): x` → (`amend`, `x`); `merge topic: Fast-forward` → (`merge`,
/// `topic: Fast-forward`).
fn split_subject(subject: &str) -> (String, String) {
    let Some((head, rest)) = subject.split_once(':') else {
        return (String::new(), subject.trim().to_string());
    };
    let rest = rest.trim();
    let head = head.trim();
    let (word, extra) = head.split_once(' ').unwrap_or((head, ""));
    let word = word.to_lowercase();
    let (action, extra) = match (word.as_str(), extra) {
        ("commit", "(amend)") => ("amend", ""),
        ("commit", "(merge)") => ("merge", ""),
        ("commit", "(cherry-pick)") => ("cherry-pick", ""),
        ("commit", "(initial)") => ("commit", ""),
        (w, e) => (w, e),
    };
    let message = if extra.is_empty() {
        rest.to_string()
    } else {
        format!("{extra}: {rest}")
    };
    (action.to_string(), message)
}

/// NUL-separated [`REFLOG_FORMAT`] records, newest first. `name` is what the selectors are
/// called (`HEAD`, a branch). `reachable` starts true; see [`mark_lost`].
pub fn parse_reflog(data: &[u8], name: &str) -> Vec<ReflogEntry> {
    let mut out = Vec::new();
    for rec in data.split(|&b| b == 0) {
        let rec = String::from_utf8_lossy(rec);
        // the subject comes last: whatever it holds stays in it
        let mut f = rec.splitn(3, '\x1f');
        let (Some(sha), Some(at), Some(subject)) = (f.next(), f.next(), f.next()) else {
            continue;
        };
        let date = at
            .rsplit_once("@{")
            .and_then(|(_, t)| t.strip_suffix('}'))
            .and_then(|t| t.parse().ok())
            .unwrap_or(0);
        let (action, message) = split_subject(subject.trim_end());
        out.push(ReflogEntry {
            sha: sha.trim().to_string(),
            selector: format!("{name}@{{{}}}", out.len()),
            action,
            message,
            date,
            reachable: true,
        });
    }
    out
}

/// Marks the entries whose commit is listed in `lost` (`git rev-list` output: one sha a line).
pub fn mark_lost(entries: &mut [ReflogEntry], lost: &[u8]) {
    let lost: std::collections::HashSet<&[u8]> = lost.split(|&b| b == b'\n').collect();
    for e in entries {
        e.reachable = !lost.contains(e.sha.as_bytes());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_records_and_normalises_actions() {
        let data = b"aaa\x1fHEAD@{300}\x1fcommit (amend): fix: x \x1f y\0\
bbb\x1fHEAD@{200}\x1fmerge topic: Fast-forward\0\
ccc\x1fHEAD@{100}\x1frebase (pick): add\0\
ddd\x1fHEAD@{90}\x1fBranch: renamed refs/heads/a to refs/heads/b\0\
eee\x1fHEAD@{80}\x1f\0";
        let e = parse_reflog(data, "HEAD");
        let got: Vec<(&str, &str, i64)> = e
            .iter()
            .map(|e| (e.action.as_str(), e.message.as_str(), e.date))
            .collect();
        assert_eq!(
            got,
            [
                ("amend", "fix: x \x1f y", 300),
                ("merge", "topic: Fast-forward", 200),
                ("rebase", "(pick): add", 100),
                ("branch", "renamed refs/heads/a to refs/heads/b", 90),
                ("", "", 80),
            ]
        );
        assert_eq!(e[2].selector, "HEAD@{2}");
    }

    #[test]
    fn marks_lost_commits() {
        let mut e = parse_reflog(b"aaa\x1fx@{1}\x1fa: b\0bbb\x1fx@{1}\x1fa: b\0", "x");
        mark_lost(&mut e, b"bbb\nccc\n");
        assert_eq!((e[0].reachable, e[1].reachable), (true, false));
    }

    #[test]
    fn only_ref_names_pass() {
        assert_eq!(reflog_ref(None).as_deref(), Some("HEAD"));
        assert_eq!(reflog_ref(Some("a/b")).as_deref(), Some("refs/heads/a/b"));
        assert_eq!(
            reflog_ref(Some("refs/stash")).as_deref(),
            Some("refs/stash")
        );
        for bad in [
            "", "-n1", "--all", "a..b", "HEAD@{1}", "x^", "a b", "a\nb", "a*",
        ] {
            assert_eq!(reflog_ref(Some(bad)), None, "{bad:?}");
        }
    }
}
