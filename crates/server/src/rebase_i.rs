//! Interactive rebase without an editor.
//!
//! `git rebase -i` runs with `GIT_SEQUENCE_EDITOR` and `GIT_EDITOR` pointing
//! at this very binary (`ratatosk __rebase-todo` / `ratatosk __rebase-editor`).
//! The todo list and the reword/squash messages live under
//! `<git dir>/ratatosk-rebase/`, so a rebase that stops on conflicts keeps
//! getting the right messages when `Operation` continues it later. The
//! editor finds which message git wants from the last line of
//! `rebase-merge/done` (the step being committed), so it never depends on
//! counting editor calls. The directory is removed once the rebase is over.
//!
//! Nothing user-supplied ever reaches a shell: the editor commands contain
//! only the (quoted) path of this binary and of the state directory; the
//! todo holds only commit ids and action words; messages travel in a file.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Command;

use ratatosk_protocol::{
    ErrorCode, OperationAction, PlanCommit, RebaseAction, RebaseStep, RpcError,
};
use serde::{Deserialize, Serialize};

use crate::diff::check_rev;
use crate::git::{self, Output};
use crate::ops::{self, conflict_or_failure, summary, Stream};
use crate::status;

/// Longest plan offered; beyond this a todo list is not something to edit by hand.
const MAX_PLAN: usize = 5000;

const STATE_DIR: &str = "ratatosk-rebase";
const STATE_FILE: &str = "state.json";
const TODO_FILE: &str = "todo";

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

/// What the editor needs, written before the rebase starts.
#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct State {
    /// HEAD before the rebase; matched against `rebase-merge/orig-head` so a
    /// leftover directory never feeds messages into some other rebase.
    orig_head: String,
    /// Message to supply when git edits the commit made by this step (full id).
    messages: BTreeMap<String, String>,
    /// `core.commentChar`/`core.commentString`, when set to a fixed value.
    #[serde(default)]
    comment: Option<String>,
}

pub struct Plan {
    pub onto_sha: String,
    pub head_sha: String,
    pub branch: String,
    pub commits: Vec<PlanCommit>,
}

fn rev_parse(root: &Path, rev: &str) -> Result<Option<String>, RpcError> {
    let out = git::run(
        git::read_cmd(root)
            .args(["rev-parse", "--verify", "-q", "--end-of-options"])
            .arg(rev),
    )?;
    Ok(out
        .ok()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
        .filter(|s| !s.is_empty()))
}

/// The branch being rebased, HEAD and `onto`, resolved: (branch, head, onto).
pub fn resolve(root: &Path, onto: &str) -> Result<(String, String, String), RpcError> {
    check_rev("onto", onto)?;
    let branch = {
        let out = git::run(git::read_cmd(root).args(["symbolic-ref", "-q", "HEAD"]))?;
        let full = String::from_utf8_lossy(&out.stdout).trim().to_string();
        match full.strip_prefix("refs/heads/") {
            Some(b) if out.ok() => b.to_string(),
            _ => return Err(bad("HEAD is detached; check out a branch to rebase it")),
        }
    };
    let head_sha = rev_parse(root, "HEAD^{commit}")?
        .ok_or_else(|| bad("the current branch has no commits yet"))?;
    let onto_sha = rev_parse(root, &format!("{onto}^{{commit}}"))?.ok_or_else(|| RpcError {
        code: ErrorCode::NotFound,
        message: format!("no commit {onto}"),
    })?;
    Ok((branch, head_sha, onto_sha))
}

/// The commits `git rebase -i <onto>` would list, oldest first.
pub fn plan_for(root: &Path, onto: &str) -> Result<Plan, RpcError> {
    let (branch, head_sha, onto_sha) = resolve(root, onto)?;
    let range = format!("{onto_sha}..{head_sha}");
    let merges = git::run_ok(
        git::read_cmd(root).args(["rev-list", "--merges", "--count", &range, "--"]),
        "rev-list",
    )?;
    let merges: u64 = String::from_utf8_lossy(&merges.stdout)
        .trim()
        .parse()
        .unwrap_or(0);
    if merges > 0 {
        return Err(bad(format!(
            "{merges} merge commit(s) between {onto} and HEAD; an interactive rebase \
             would flatten them, so it is not offered here"
        )));
    }
    // like git rebase: commits whose patch is already in `onto` are skipped
    let out = git::run_ok(
        git::read_cmd(root).args([
            "log",
            "--reverse",
            "--no-merges",
            "--cherry-pick",
            "--right-only",
            "--format=%H%x00%h%x00%an%x00%at%x00%s",
            &format!("{onto_sha}...{head_sha}"),
            "--",
        ]),
        "log",
    )?;
    let mut commits = Vec::new();
    for line in String::from_utf8_lossy(&out.stdout).lines() {
        let f: Vec<&str> = line.splitn(5, '\0').collect();
        if f.len() < 5 {
            continue;
        }
        commits.push(PlanCommit {
            sha: f[0].to_string(),
            short: f[1].to_string(),
            author: f[2].to_string(),
            time: f[3].parse().unwrap_or(0),
            summary: f[4].to_string(),
            merge: false,
        });
        if commits.len() > MAX_PLAN {
            return Err(bad(format!(
                "more than {MAX_PLAN} commits to rebase; pick a closer base"
            )));
        }
    }
    Ok(Plan {
        onto_sha,
        head_sha,
        branch,
        commits,
    })
}

/// Checks `steps` against the plan and builds the todo text and the
/// messages keyed by the step whose commit git will edit.
pub fn build(
    plan: &Plan,
    steps: &[RebaseStep],
) -> Result<(String, BTreeMap<String, String>), RpcError> {
    if plan.commits.is_empty() {
        return Err(bad(
            "nothing to rebase: HEAD has no commits on top of that base",
        ));
    }
    let planned: HashSet<&str> = plan.commits.iter().map(|c| c.sha.as_str()).collect();
    let mut seen = HashSet::new();
    for s in steps {
        if !seen.insert(s.sha.to_ascii_lowercase()) {
            return Err(bad(format!("commit {} is listed twice", s.sha)));
        }
    }
    let given: HashSet<String> = steps.iter().map(|s| s.sha.to_ascii_lowercase()).collect();
    if given.len() != planned.len() || !planned.iter().all(|p| given.contains(*p)) {
        return Err(conflict(
            "The commits to rebase changed; load the plan again and retry.",
        ));
    }
    let mut todo = String::new();
    let mut messages = BTreeMap::new();
    let mut have_base = false;
    // (sha of the last step of the current squash/fixup run, its message)
    let mut run: Option<(String, Option<String>)> = None;
    let mut any_squash = false;
    let flush = |run: &mut Option<(String, Option<String>)>,
                 any_squash: &mut bool,
                 messages: &mut BTreeMap<String, String>| {
        if let Some((end, Some(m))) = run.take() {
            if *any_squash {
                messages.insert(end, m);
            }
        }
        *any_squash = false;
    };
    for s in steps {
        let sha = s.sha.to_ascii_lowercase();
        let msg = s.message.as_deref();
        if let Some(m) = msg {
            if m.contains('\0') {
                return Err(bad("a commit message cannot contain NUL"));
            }
        }
        let word = match s.action {
            RebaseAction::Pick => "pick",
            RebaseAction::Reword => "reword",
            RebaseAction::Squash => "squash",
            RebaseAction::Fixup => "fixup",
            RebaseAction::Drop => "drop",
        };
        match s.action {
            RebaseAction::Pick | RebaseAction::Reword => {
                flush(&mut run, &mut any_squash, &mut messages);
                if s.action == RebaseAction::Reword {
                    let m = msg
                        .filter(|m| !m.trim().is_empty())
                        .ok_or_else(|| bad(format!("reword of {} needs a message", s.sha)))?;
                    messages.insert(sha.clone(), m.to_string());
                } else if msg.is_some() {
                    return Err(bad(format!(
                        "a message only goes with reword or squash ({} is pick)",
                        s.sha
                    )));
                }
                have_base = true;
            }
            RebaseAction::Squash | RebaseAction::Fixup => {
                if !have_base {
                    return Err(bad(format!(
                        "the first commit cannot be {word}: there is nothing before it to meld into"
                    )));
                }
                if s.action == RebaseAction::Fixup && msg.is_some() {
                    return Err(bad(format!(
                        "fixup keeps the previous message; use squash to give one ({})",
                        s.sha
                    )));
                }
                let prev = run.take().and_then(|(_, m)| m);
                let mine = msg.filter(|m| !m.trim().is_empty()).map(str::to_string);
                if s.action == RebaseAction::Squash {
                    any_squash = true;
                }
                run = Some((sha.clone(), mine.or(prev)));
            }
            RebaseAction::Drop => {
                // git ends a squash run at any other command, drop included
                flush(&mut run, &mut any_squash, &mut messages);
                if msg.is_some() {
                    return Err(bad(format!(
                        "a message only goes with reword or squash ({} is drop)",
                        s.sha
                    )));
                }
            }
        }
        todo.push_str(word);
        todo.push(' ');
        todo.push_str(&sha);
        todo.push('\n');
    }
    flush(&mut run, &mut any_squash, &mut messages);
    Ok((todo, messages))
}

pub fn state_dir(git_dir: &Path) -> PathBuf {
    git_dir.join(STATE_DIR)
}

/// Removes the state directory unless a rebase is still in progress.
pub fn cleanup(git_dir: &Path) {
    if status::operation(git_dir).as_deref() != Some("rebase") {
        let _ = std::fs::remove_dir_all(state_dir(git_dir));
    }
}

/// A word for `sh`, which runs git's editor commands. On Windows (git's own sh) a
/// path is written with forward slashes: backslashes are easily lost to one more
/// round of unquoting, and `C:/dir/app.exe` runs just the same.
pub fn sh_quote(s: &str) -> String {
    let s = if cfg!(windows) {
        std::borrow::Cow::Owned(s.replace('\\', "/"))
    } else {
        std::borrow::Cow::Borrowed(s)
    };
    format!("'{}'", s.replace('\'', r"'\''"))
}

fn editor_cmds(dir: &Path) -> Result<(String, String), RpcError> {
    let exe = std::env::current_exe()
        .map_err(|e| git::internal(format!("cannot find the ratatosk binary\n{e}")))?;
    let exe = sh_quote(&exe.to_string_lossy());
    let dir = sh_quote(&dir.to_string_lossy());
    Ok((
        format!("{exe} __rebase-todo {dir}"),
        format!("{exe} __rebase-editor {dir}"),
    ))
}

/// Points git's editors at this binary and keeps supplied messages verbatim
/// (the default cleanup would strip their lines that start with `#`; the
/// editor strips git's own comment lines instead).
fn with_editors(c: &mut Command, dir: &Path) -> Result<(), RpcError> {
    let (seq, edit) = editor_cmds(dir)?;
    c.env("GIT_SEQUENCE_EDITOR", seq).env("GIT_EDITOR", edit);
    Ok(())
}

pub fn comment_setting(root: &Path) -> Option<String> {
    ["core.commentString", "core.commentChar"]
        .iter()
        .find_map(|k| {
            let out = git::run(git::read_cmd(root).args(["config", "--get", k])).ok()?;
            let v = String::from_utf8_lossy(&out.stdout).trim_end().to_string();
            (out.ok() && !v.is_empty()).then_some(v)
        })
        .filter(|v| v != "auto")
}

pub fn run(
    root: &Path,
    git_dir: &Path,
    onto: &str,
    steps: &[RebaseStep],
    keep_merges: bool,
    stream: Stream,
) -> Result<Option<String>, RpcError> {
    if let Some(op) = status::operation(git_dir) {
        return Err(bad(format!(
            "a {op} is in progress; finish or abort it first"
        )));
    }
    let (plan, todo, messages) = if keep_merges {
        let mp = crate::rebase_merges::plan(root, git_dir, onto)?;
        let (todo, messages) = crate::rebase_merges::build(&mp, steps)?;
        (mp.plan, todo, messages)
    } else {
        let plan = plan_for(root, onto)?;
        let (todo, messages) = build(&plan, steps)?;
        (plan, todo, messages)
    };
    let dir = state_dir(git_dir);
    let _ = std::fs::remove_dir_all(&dir);
    let write = || -> std::io::Result<()> {
        std::fs::create_dir_all(&dir)?;
        std::fs::write(dir.join(TODO_FILE), &todo)?;
        let state = State {
            orig_head: plan.head_sha.clone(),
            messages,
            comment: comment_setting(root),
        };
        std::fs::write(
            dir.join(STATE_FILE),
            serde_json::to_vec_pretty(&state).map_err(std::io::Error::other)?,
        )
    };
    write().map_err(|e| git::internal(format!("cannot write the rebase plan\n{e}")))?;
    let mut c = git::cmd(root);
    c.args(["-c", "commit.cleanup=whitespace", "rebase", "-i"]);
    if keep_merges {
        c.arg("--rebase-merges");
    }
    if git::version() >= (2, 26) {
        // a commit that becomes empty after reordering is dropped, not a stop
        c.arg("--empty=drop");
    }
    c.arg(&plan.onto_sha);
    with_editors(&mut c, &dir)?;
    let out = stream(&mut c);
    let result = match out {
        Ok(out) if out.ok() => Ok(summary(&out)),
        Ok(out) => Err(conflict_or_failure("rebase", &out, git_dir)),
        Err(e) => Err(e),
    };
    cleanup(git_dir);
    result
}

/// Our state applies to the rebase in progress (not one started elsewhere).
fn state_matches(git_dir: &Path) -> bool {
    let Ok(raw) = std::fs::read(state_dir(git_dir).join(STATE_FILE)) else {
        return false;
    };
    let Ok(state) = serde_json::from_slice::<State>(&raw) else {
        return false;
    };
    let orig =
        std::fs::read_to_string(git_dir.join("rebase-merge").join("orig-head")).unwrap_or_default();
    !state.orig_head.is_empty() && orig.trim().eq_ignore_ascii_case(&state.orig_head)
}

/// `Operation`: like [`ops::operation`], but continuing or skipping one of
/// our interactive rebases keeps supplying its messages; afterwards the
/// state directory goes once nothing is in progress.
pub fn operation(
    root: &Path,
    git_dir: &Path,
    action: OperationAction,
) -> Result<Option<String>, RpcError> {
    let ours = action != OperationAction::Abort
        && status::operation(git_dir).as_deref() == Some("rebase")
        && state_matches(git_dir);
    let result = if ours {
        let mut c = git::cmd(root);
        c.args(["-c", "commit.cleanup=whitespace", "rebase"]).arg(
            if action == OperationAction::Continue {
                "--continue"
            } else {
                "--skip"
            },
        );
        with_editors(&mut c, &state_dir(git_dir))?;
        let out: Output = git::run(&mut c)?;
        if out.ok() {
            Ok(summary(&out))
        } else {
            Err(conflict_or_failure("rebase", &out, git_dir))
        }
    } else {
        ops::operation(root, git_dir, action)
    };
    cleanup(git_dir);
    result
}

// ───────────────────────── editor side ─────────────────────────
//
// These run as `ratatosk __rebase-todo <dir> <file>` and
// `ratatosk __rebase-editor <dir> <file>`, started by git.

/// GIT_SEQUENCE_EDITOR: replaces git's todo list with ours.
pub fn todo_editor(dir: &Path, file: &Path) -> Result<(), String> {
    let todo = std::fs::read(dir.join(TODO_FILE)).map_err(|e| format!("read todo: {e}"))?;
    std::fs::write(file, todo).map_err(|e| format!("write {}: {e}", file.display()))
}

/// The id named by the last command in `rebase-merge/done`.
fn current_step(git_dir: &Path) -> Option<String> {
    let done = std::fs::read_to_string(git_dir.join("rebase-merge").join("done")).ok()?;
    let line = done
        .lines()
        .map(str::trim)
        .rfind(|l| !l.is_empty() && !l.starts_with('#'))?;
    let mut it = line.split_whitespace();
    let _cmd = it.next()?;
    let mut id = it.next()?;
    // "fixup -C <id>" / "fixup -c <id>"
    if id.starts_with('-') {
        id = it.next()?;
    }
    (id.len() >= 4 && id.chars().all(|c| c.is_ascii_hexdigit())).then(|| id.to_ascii_lowercase())
}

/// The prefix git used for its comment lines in `text`, if recognisable.
fn detect_comment(text: &str) -> Option<String> {
    const MARKERS: [&str; 2] = [
        " Please enter the commit message",
        " This is a combination of",
    ];
    text.lines().find_map(|l| {
        MARKERS.iter().find_map(|m| {
            let pos = l.find(m)?;
            let prefix = &l[..pos];
            (!prefix.is_empty() && prefix.len() <= 8 && !prefix.contains(char::is_alphanumeric))
                .then(|| prefix.to_string())
        })
    })
}

/// Drops git's comment lines, as its default `strip` cleanup would.
fn strip_comments(text: &str, prefix: &str) -> String {
    let mut out = String::new();
    for l in text.split_inclusive('\n') {
        if !l.starts_with(prefix) {
            out.push_str(l);
        }
    }
    out
}

/// GIT_EDITOR: writes the message planned for the step being committed, or
/// leaves git's text minus its comment lines.
pub fn message_editor(dir: &Path, file: &Path) -> Result<(), String> {
    let state: State = std::fs::read(dir.join(STATE_FILE))
        .ok()
        .and_then(|raw| serde_json::from_slice(&raw).ok())
        .unwrap_or_default();
    let git_dir = dir.parent().unwrap_or(dir);
    let planned = current_step(git_dir).and_then(|id| {
        state
            .messages
            .iter()
            .find(|(sha, _)| sha.starts_with(&id) || id.starts_with(sha.as_str()))
            .map(|(_, m)| m.clone())
    });
    let new = match planned {
        Some(m) => {
            let mut m = m;
            if !m.ends_with('\n') {
                m.push('\n');
            }
            m
        }
        None => {
            let text = std::fs::read_to_string(file)
                .map_err(|e| format!("read {}: {e}", file.display()))?;
            let prefix = detect_comment(&text)
                .or(state.comment)
                .unwrap_or_else(|| "#".into());
            strip_comments(&text, &prefix)
        }
    };
    std::fs::write(file, new).map_err(|e| format!("write {}: {e}", file.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn step(sha: &str, action: RebaseAction, message: Option<&str>) -> RebaseStep {
        RebaseStep {
            sha: sha.into(),
            action,
            message: message.map(str::to_string),
        }
    }

    fn plan_of(shas: &[&str]) -> Plan {
        Plan {
            onto_sha: "0".repeat(40),
            head_sha: "f".repeat(40),
            branch: "main".into(),
            commits: shas
                .iter()
                .map(|s| PlanCommit {
                    sha: s.to_string(),
                    short: s[..4].to_string(),
                    summary: String::new(),
                    author: String::new(),
                    time: 0,
                    merge: false,
                })
                .collect(),
        }
    }

    #[test]
    fn builds_todo_and_keys_messages_by_the_edited_step() {
        use RebaseAction::*;
        let p = plan_of(&["aaaa1", "bbbb2", "cccc3", "dddd4", "eeee5"]);
        let (todo, msgs) = build(
            &p,
            &[
                step("cccc3", Reword, Some("new \"c\"\n\nbody")),
                step("aaaa1", Pick, None),
                step("bbbb2", Squash, Some("early")),
                step("dddd4", Fixup, None),
                step("eeee5", Drop, None),
            ],
        )
        .unwrap();
        assert_eq!(
            todo,
            "reword cccc3\npick aaaa1\nsquash bbbb2\nfixup dddd4\ndrop eeee5\n"
        );
        assert_eq!(msgs.get("cccc3").unwrap(), "new \"c\"\n\nbody");
        // the run ends at the fixup, which is where git opens the editor
        assert_eq!(msgs.get("dddd4").unwrap(), "early");
        assert_eq!(msgs.len(), 2);
    }

    #[test]
    fn fixup_only_runs_need_no_message() {
        use RebaseAction::*;
        let p = plan_of(&["aaaa1", "bbbb2"]);
        let (_, msgs) =
            build(&p, &[step("aaaa1", Pick, None), step("bbbb2", Fixup, None)]).unwrap();
        assert!(msgs.is_empty());
    }

    #[test]
    fn refusals() {
        use RebaseAction::*;
        let p = plan_of(&["aaaa1", "bbbb2"]);
        let code = |steps: &[RebaseStep]| build(&p, steps).unwrap_err().code;
        assert_eq!(
            code(&[step("aaaa1", Pick, None)]),
            ErrorCode::Conflict,
            "missing commit"
        );
        assert_eq!(
            code(&[
                step("aaaa1", Pick, None),
                step("bbbb2", Pick, None),
                step("cccc3", Pick, None)
            ]),
            ErrorCode::Conflict
        );
        assert_eq!(
            code(&[step("aaaa1", Pick, None), step("aaaa1", Pick, None)]),
            ErrorCode::BadRequest
        );
        assert_eq!(
            code(&[step("aaaa1", Squash, None), step("bbbb2", Pick, None)]),
            ErrorCode::BadRequest
        );
        assert_eq!(
            code(&[step("aaaa1", Drop, None), step("bbbb2", Fixup, None)]),
            ErrorCode::BadRequest
        );
        assert_eq!(
            code(&[step("aaaa1", Reword, Some("  ")), step("bbbb2", Pick, None)]),
            ErrorCode::BadRequest
        );
        assert_eq!(
            code(&[step("aaaa1", Pick, Some("x")), step("bbbb2", Pick, None)]),
            ErrorCode::BadRequest
        );
        assert_eq!(
            code(&[step("aaaa1", Pick, None), step("bbbb2", Fixup, Some("x"))]),
            ErrorCode::BadRequest
        );
        assert!(build(&plan_of(&[]), &[]).is_err());
    }

    #[test]
    fn quoting_and_comment_handling() {
        assert_eq!(sh_quote("/a b/it's"), r"'/a b/it'\''s'");
        let text = "Fix\n\n#42 keep\n; Please enter the commit message for your changes.\n; x\n";
        assert_eq!(detect_comment(text).as_deref(), Some(";"));
        assert_eq!(strip_comments(text, ";"), "Fix\n\n#42 keep\n");
        assert_eq!(
            detect_comment("# This is a combination of 2 commits.\n").as_deref(),
            Some("#")
        );
        assert_eq!(detect_comment("plain\n"), None);
    }
}
