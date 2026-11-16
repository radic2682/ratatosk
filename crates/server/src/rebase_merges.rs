//! Interactive rebase that keeps merge commits (`--rebase-merges`).
//!
//! The plan is git's own todo: `git rebase -i --rebase-merges` runs with a
//! sequence editor (`ratatosk __rebase-capture`) that copies the todo out and
//! leaves it empty, which makes git stop with "nothing to do" before it
//! touches HEAD, the index or the work tree. Hooks are switched off for that
//! run (`core.hooksPath` pointing at nothing) and autostash is refused, so
//! asking for a plan changes nothing.
//!
//! Editing: only the picks of non-merge commits can change (action, order
//! within their linear segment); every other line (`label`, `reset`,
//! `merge -C`, `update-ref`, …) is written back exactly as git produced it.
//! Each segment is checked and built with the ordinary interactive-rebase
//! rules ([`rebase_i::build`]), since git ends a squash chain at any other
//! command anyway.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;

use ratatosk_protocol::{ErrorCode, PlanCommit, PlanLine, PlanLineKind, RebaseStep, RpcError};

use crate::git;
use crate::rebase_i::{self, Plan};
use crate::status;

const CAPTURE_DIR: &str = "ratatosk-rebase-plan";
const CAPTURE_FILE: &str = "todo";
/// Longest plan offered (lines of the todo).
const MAX_LINES: usize = 10_000;

fn bad(message: impl Into<String>) -> RpcError {
    RpcError {
        code: ErrorCode::BadRequest,
        message: message.into(),
    }
}

fn conflict(message: impl Into<String>) -> RpcError {
    RpcError {
        code: ErrorCode::Conflict,
        message: message.into(),
    }
}

/// A `keep_merges` plan: commit metadata (in todo order) plus the todo.
pub struct MergePlan {
    pub plan: Plan,
    pub lines: Vec<PlanLine>,
}

/// `ratatosk __rebase-capture <out> <todo>`: git's sequence editor while
/// planning. Copies the todo to `out` and empties it.
pub fn capture_editor(out: &Path, todo: &Path) -> Result<(), String> {
    let data = std::fs::read(todo).map_err(|e| format!("read {}: {e}", todo.display()))?;
    std::fs::write(out, data).map_err(|e| format!("write {}: {e}", out.display()))?;
    std::fs::write(todo, b"").map_err(|e| format!("write {}: {e}", todo.display()))
}

/// Line kind from a todo verb (long or abbreviated form).
fn kind_of(verb: &str) -> PlanLineKind {
    match verb {
        "pick" | "p" => PlanLineKind::Pick,
        "label" | "l" => PlanLineKind::Label,
        "reset" | "t" => PlanLineKind::Reset,
        "merge" | "m" => PlanLineKind::Merge,
        "update-ref" | "u" => PlanLineKind::UpdateRef,
        _ => PlanLineKind::Other,
    }
}

/// Parses git's todo. `full` maps every commit of the range to itself, for
/// expanding the abbreviated ids. Comment and empty lines are dropped.
pub fn parse_todo(
    text: &str,
    comment: &str,
    full: &dyn Fn(&str) -> Option<String>,
) -> Result<Vec<PlanLine>, RpcError> {
    let mut lines = Vec::new();
    let mut segment = 0u32;
    for raw in text.lines() {
        let line = raw.trim_end_matches('\r');
        let t = line.trim_start();
        if t.is_empty() || t.starts_with(comment) || t.starts_with('#') {
            continue;
        }
        let mut words = t.split_whitespace();
        let verb = words.next().unwrap_or("");
        let kind = kind_of(verb);
        let sha = match kind {
            PlanLineKind::Pick => {
                let id = words.next().unwrap_or("");
                Some(full(id).ok_or_else(|| {
                    git::internal(format!("rebase plan names an unknown commit: {line}"))
                })?)
            }
            PlanLineKind::Merge => {
                // merge [-C <id> | -c <id>] <label> [# subject]
                match words.next() {
                    Some("-C" | "-c") => words.next().and_then(full),
                    _ => None,
                }
            }
            _ => None,
        };
        if kind != PlanLineKind::Pick {
            segment += 1;
        }
        lines.push(PlanLine {
            kind,
            line: line.to_string(),
            sha,
            segment,
        });
        if lines.len() > MAX_LINES {
            return Err(bad(format!(
                "the rebase plan is longer than {MAX_LINES} lines; pick a closer base"
            )));
        }
    }
    Ok(lines)
}

/// Commits of `onto..head` (merges included): full id → metadata.
fn range_commits(
    root: &Path,
    onto: &str,
    head: &str,
) -> Result<HashMap<String, PlanCommit>, RpcError> {
    let out = git::run_ok(
        git::read_cmd(root).args([
            "log",
            "--format=%H%x00%h%x00%an%x00%at%x00%P%x00%s",
            &format!("{onto}..{head}"),
            "--",
        ]),
        "log",
    )?;
    let mut map = HashMap::new();
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        let f: Vec<&str> = line.splitn(6, '\0').collect();
        if f.len() < 6 {
            continue;
        }
        map.insert(
            f[0].to_string(),
            PlanCommit {
                sha: f[0].to_string(),
                short: f[1].to_string(),
                author: f[2].to_string(),
                time: f[3].parse().unwrap_or(0),
                merge: f[4].split_whitespace().count() > 1,
                summary: f[5].to_string(),
            },
        );
        if map.len() > MAX_LINES {
            return Err(bad(format!(
                "more than {MAX_LINES} commits to rebase; pick a closer base"
            )));
        }
    }
    Ok(map)
}

/// git's `--rebase-merges` todo for rebasing the current branch onto `onto`.
pub fn plan(root: &Path, git_dir: &Path, onto: &str) -> Result<MergePlan, RpcError> {
    if let Some(op) = status::operation(git_dir) {
        return Err(bad(format!(
            "a {op} is in progress; finish or abort it first"
        )));
    }
    let (branch, head_sha, onto_sha) = rebase_i::resolve(root, onto)?;
    let commits = range_commits(root, &onto_sha, &head_sha)?;
    let dir = git_dir.join(CAPTURE_DIR);
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir)
        .map_err(|e| git::internal(format!("cannot write the rebase plan\n{e}")))?;
    let captured = dir.join(CAPTURE_FILE);
    let exe = std::env::current_exe()
        .map_err(|e| git::internal(format!("cannot find the ratatosk binary\n{e}")))?;
    let editor = format!(
        "{} __rebase-capture {}",
        rebase_i::sh_quote(&exe.to_string_lossy()),
        rebase_i::sh_quote(&captured.to_string_lossy())
    );
    let mut c = git::cmd(root);
    c.arg("-c")
        .arg(format!(
            "core.hooksPath={}",
            dir.join("no-hooks").to_string_lossy()
        ))
        .args(["rebase", "-i", "--rebase-merges", "--no-autostash"])
        .arg(&onto_sha)
        .env("GIT_SEQUENCE_EDITOR", editor);
    let out = git::run(&mut c);
    // whatever happened, no rebase may be left behind by a plan
    if status::operation(git_dir).as_deref() == Some("rebase") {
        let _ = git::run(git::cmd(root).args(["rebase", "--quit"]));
    }
    let todo = std::fs::read_to_string(&captured).ok();
    let _ = std::fs::remove_dir_all(&dir);
    let out = out?;
    let Some(todo) = todo else {
        let msg = out.message();
        let lower = msg.to_lowercase();
        if lower.contains("unstaged changes")
            || lower.contains("uncommitted changes")
            || lower.contains("commit or stash")
        {
            return Err(bad(format!(
                "the work tree has changes; commit or stash them before a rebase that keeps merges\n{msg}"
            )));
        }
        return Err(git::git_failed("rebase (planning)", &out));
    };
    let full = |id: &str| -> Option<String> {
        if id.len() < 4 {
            return None;
        }
        let id = id.to_ascii_lowercase();
        let mut hits = commits.keys().filter(|k| k.starts_with(&id));
        let first = hits.next()?;
        hits.next().is_none().then(|| first.clone())
    };
    let comment = rebase_i::comment_setting(root).unwrap_or_else(|| "#".into());
    let lines = parse_todo(&todo, &comment, &full)?;
    let mut listed = Vec::new();
    for l in &lines {
        if let Some(sha) = &l.sha {
            if let Some(c) = commits.get(sha) {
                let mut c = c.clone();
                c.merge = l.kind == PlanLineKind::Merge;
                listed.push(c);
            }
        }
    }
    Ok(MergePlan {
        plan: Plan {
            onto_sha,
            head_sha,
            branch,
            commits: listed,
        },
        lines,
    })
}

/// Checks `steps` against a `keep_merges` plan and builds the todo text and
/// the messages keyed by the step whose commit git will edit.
pub fn build(
    mp: &MergePlan,
    steps: &[RebaseStep],
) -> Result<(String, BTreeMap<String, String>), RpcError> {
    let picks: HashMap<&str, u32> = mp
        .lines
        .iter()
        .filter(|l| l.kind == PlanLineKind::Pick)
        .filter_map(|l| Some((l.sha.as_deref()?, l.segment)))
        .collect();
    let merges: HashSet<&str> = mp
        .lines
        .iter()
        .filter(|l| l.kind == PlanLineKind::Merge)
        .filter_map(|l| l.sha.as_deref())
        .collect();
    if picks.is_empty() && merges.is_empty() {
        return Err(bad(
            "nothing to rebase: HEAD has no commits on top of that base",
        ));
    }
    let mut seen = HashSet::new();
    for s in steps {
        let sha = s.sha.to_ascii_lowercase();
        if merges.contains(sha.as_str()) {
            return Err(bad(format!(
                "merge commit {} is replayed as planned; leave it out of the steps",
                s.sha
            )));
        }
        if !seen.insert(sha) {
            return Err(bad(format!("commit {} is listed twice", s.sha)));
        }
    }
    if seen.len() != picks.len() || !picks.keys().all(|p| seen.contains(*p)) {
        return Err(conflict(
            "The commits to rebase changed; load the plan again and retry.",
        ));
    }
    // steps per segment, in the given order; segments may never go back
    let mut by_segment: BTreeMap<u32, Vec<RebaseStep>> = BTreeMap::new();
    let mut last = 0u32;
    for s in steps {
        let sha = s.sha.to_ascii_lowercase();
        let seg = picks[sha.as_str()];
        if seg < last {
            return Err(bad(format!(
                "commit {} can only move within its own part of the history \
                 (between the same merges and branch points)",
                s.sha
            )));
        }
        last = seg;
        by_segment
            .entry(seg)
            .or_default()
            .push(RebaseStep { sha, ..s.clone() });
    }
    let mut built: HashMap<u32, String> = HashMap::new();
    let mut messages = BTreeMap::new();
    for (seg, seg_steps) in &by_segment {
        let mini = Plan {
            onto_sha: mp.plan.onto_sha.clone(),
            head_sha: mp.plan.head_sha.clone(),
            branch: mp.plan.branch.clone(),
            commits: seg_steps
                .iter()
                .map(|s| PlanCommit {
                    sha: s.sha.clone(),
                    short: String::new(),
                    summary: String::new(),
                    author: String::new(),
                    time: 0,
                    merge: false,
                })
                .collect(),
        };
        let (todo, msgs) = rebase_i::build(&mini, seg_steps)?;
        built.insert(*seg, todo);
        messages.extend(msgs);
    }
    let mut todo = String::new();
    for l in &mp.lines {
        if l.kind == PlanLineKind::Pick {
            if let Some(text) = built.remove(&l.segment) {
                todo.push_str(&text);
            }
        } else {
            todo.push_str(&l.line);
            todo.push('\n');
        }
    }
    Ok((todo, messages))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatosk_protocol::RebaseAction;

    fn sha(c: char) -> String {
        c.to_string().repeat(40)
    }

    const TODO: &str = "label onto\n\n# Branch side\nreset onto\npick aaaaaaa a1\npick bbbbbbb b1\nlabel side\n\nreset onto\npick ccccccc c1\nmerge -C ddddddd side # Merge branch 'side'\npick eeeeeee e1\npick fffffff f1\n\n# Rebase 0000..ffff onto 0000 (7 commands)\n";

    fn plan_of() -> MergePlan {
        let full = |id: &str| -> Option<String> {
            let c = id.chars().next()?;
            "abcdef".contains(c).then(|| sha(c))
        };
        let lines = parse_todo(TODO, "#", &full).unwrap();
        MergePlan {
            plan: Plan {
                onto_sha: sha('0'),
                head_sha: sha('f'),
                branch: "main".into(),
                commits: vec![],
            },
            lines,
        }
    }

    fn step(c: char, action: RebaseAction, message: Option<&str>) -> RebaseStep {
        RebaseStep {
            sha: sha(c),
            action,
            message: message.map(str::to_string),
        }
    }

    #[test]
    fn parses_segments_and_ids() {
        let mp = plan_of();
        let kinds: Vec<(PlanLineKind, u32)> =
            mp.lines.iter().map(|l| (l.kind, l.segment)).collect();
        use PlanLineKind::*;
        assert_eq!(
            kinds,
            vec![
                (Label, 1),
                (Reset, 2),
                (Pick, 2),
                (Pick, 2),
                (Label, 3),
                (Reset, 4),
                (Pick, 4),
                (Merge, 5),
                (Pick, 5),
                (Pick, 5),
            ]
        );
        assert_eq!(mp.lines[7].sha, Some(sha('d')));
        assert_eq!(mp.lines[2].sha, Some(sha('a')));
        assert_eq!(
            mp.lines[7].line,
            "merge -C ddddddd side # Merge branch 'side'"
        );
        let bad = |id: &str| (id == "x").then(String::new);
        assert!(parse_todo("pick 1234567 x\n", "#", &bad).is_err());
    }

    #[test]
    fn builds_with_structure_kept_verbatim() {
        use RebaseAction::*;
        let mp = plan_of();
        let (todo, msgs) = build(
            &mp,
            &[
                step('b', Pick, None),
                step('a', Reword, Some("new a")),
                step('c', Drop, None),
                step('f', Pick, None),
                step('e', Squash, Some("e+f")),
            ],
        )
        .unwrap();
        assert_eq!(
            todo,
            format!(
                "label onto\nreset onto\npick {b}\nreword {a}\nlabel side\nreset onto\ndrop {c}\nmerge -C ddddddd side # Merge branch 'side'\npick {f}\nsquash {e}\n",
                a = sha('a'),
                b = sha('b'),
                c = sha('c'),
                e = sha('e'),
                f = sha('f')
            )
        );
        assert_eq!(msgs.get(&sha('a')).unwrap(), "new a");
        assert_eq!(msgs.get(&sha('e')).unwrap(), "e+f");
    }

    #[test]
    fn refuses_moves_across_segments_and_merges_in_steps() {
        use RebaseAction::*;
        let mp = plan_of();
        let all = |order: &[char]| -> Vec<RebaseStep> {
            order.iter().map(|&c| step(c, Pick, None)).collect()
        };
        let code = |steps: &[RebaseStep]| build(&mp, steps).unwrap_err().code;
        // c moved before a (into an earlier segment)
        assert_eq!(
            code(&all(&['c', 'a', 'b', 'e', 'f'])),
            ErrorCode::BadRequest
        );
        // e moved before the merge
        assert_eq!(
            code(&all(&['a', 'b', 'e', 'c', 'f'])),
            ErrorCode::BadRequest
        );
        // the merge listed as a step
        assert_eq!(
            code(&all(&['a', 'b', 'c', 'd', 'e', 'f'])),
            ErrorCode::BadRequest
        );
        // missing commit
        assert_eq!(code(&all(&['a', 'b', 'c', 'e'])), ErrorCode::Conflict);
        // squash at the start of a segment would meld across a merge
        let mut s = all(&['a', 'b', 'c', 'e', 'f']);
        s[3].action = Fixup;
        assert_eq!(code(&s), ErrorCode::BadRequest);
        // a plain reorder within a segment is fine
        assert!(build(&mp, &all(&['b', 'a', 'c', 'f', 'e'])).is_ok());
    }
}
