//! Undo / redo for operations made through Ratatosk.
//!
//! Every journaled request records what it changed as a list of [`Step`]s,
//! each with the state before and after (HEAD, a ref, a stash). Undoing
//! applies the steps backwards, redoing forwards, and each step first checks
//! that the repository is still exactly in the state it expects, so changes
//! made elsewhere (a terminal, another client) are never clobbered: the
//! entry is refused with Conflict until the state matches again. Ref changes
//! go through `git update-ref <new> <old>`, which re-checks atomically.
//!
//! The journal lives in memory and in `<git dir>/ratatosk-undo.json`, so it
//! survives reconnects. Not journaled: discard, push, fetch, pull, stash
//! save/apply/pop/clear, staging, remotes (nothing safe to undo them with,
//! or nothing in the repository's history changes).
//!
//! A merge, cherry-pick, revert or rebase that stops on conflicts is kept as
//! "pending" and becomes an entry when `Operation` (or a commit) finishes it.
//! When it was finished or aborted elsewhere instead, it is dropped.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use ratatosk_protocol::{
    ErrorCode, OperationAction, PatchMode, Request, ResetMode, RpcError, UndoEntry, UndoKind,
};
use serde::{Deserialize, Serialize};

use crate::diff::check_rev;
use crate::git;
use crate::status;
use crate::worktree;

/// Entries kept per stack.
const MAX_ENTRIES: usize = 50;
const FILE: &str = "ratatosk-undo.json";
/// The journal's name before the app was renamed from Strata; read when ours is missing.
const LEGACY_FILE: &str = "strata-undo.json";
const FILE_VERSION: u32 = 1;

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

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn short(sha: &str) -> &str {
    &sha[..sha.len().min(7)]
}

// ───────────────────────── state ─────────────────────────

/// Where HEAD points: a branch (short name) or detached, and its commit
/// (None = unborn branch).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Head {
    pub branch: Option<String>,
    pub sha: Option<String>,
}

impl Head {
    fn describe(&self) -> String {
        match (&self.branch, &self.sha) {
            (Some(b), Some(s)) => format!("{b} at {}", short(s)),
            (Some(b), None) => format!("{b} (no commits)"),
            (None, Some(s)) => format!("detached at {}", short(s)),
            (None, None) => "nothing".into(),
        }
    }
}

pub fn rev(root: &Path, name: &str) -> Result<Option<String>, RpcError> {
    let out = git::run(
        git::read_cmd(root)
            .args(["rev-parse", "--verify", "-q", "--end-of-options"])
            .arg(name),
    )?;
    Ok(out
        .ok()
        .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
        .filter(|s| !s.is_empty()))
}

pub fn head(root: &Path) -> Result<Head, RpcError> {
    let out = git::run(git::read_cmd(root).args(["symbolic-ref", "-q", "HEAD"]))?;
    let full = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let branch = out
        .ok()
        .then(|| full.strip_prefix("refs/heads/").map(str::to_string))
        .flatten();
    Ok(Head {
        branch,
        sha: rev(root, "HEAD")?,
    })
}

/// Staged or unstaged changes to tracked files (untracked files don't count).
pub fn dirty(root: &Path) -> Result<bool, RpcError> {
    let out = git::run_ok(
        git::read_cmd(root).args(["status", "--porcelain", "-uno", "-z"]),
        "status",
    )?;
    Ok(!out.stdout.is_empty())
}

pub fn branch_config(root: &Path, name: &str) -> Vec<(String, String)> {
    let prefix = format!("branch.{name}.");
    let Ok(out) = git::run(git::read_cmd(root).args(["config", "--local", "-z", "--list"])) else {
        return Vec::new();
    };
    // "key\nvalue\0"
    out.stdout
        .split(|&b| b == 0)
        .filter_map(|rec| {
            let rec = String::from_utf8_lossy(rec);
            let (k, v) = rec.split_once('\n').unwrap_or((&rec, ""));
            // section and key names are case-insensitive, the branch is not
            let lk = k.to_ascii_lowercase();
            (lk.starts_with("branch.")
                && k.len() > prefix.len()
                && k[7..].starts_with(&prefix[7..])
                && !k[prefix.len()..].contains('.'))
            .then(|| (k.to_string(), v.to_string()))
        })
        .collect()
}

fn stash_list(root: &Path) -> Result<Vec<(String, String)>, RpcError> {
    let out = git::run(git::read_cmd(root).args([
        "log",
        "-g",
        "--format=%H%x00%gs",
        "refs/stash",
        "--",
    ]))?;
    if !out.ok() {
        return Ok(Vec::new());
    }
    Ok(String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| l.split_once('\0'))
        .map(|(a, b)| (a.to_string(), b.to_string()))
        .collect())
}

fn zero(like: &str) -> String {
    "0".repeat(like.len().max(40))
}

// ───────────────────────── steps ─────────────────────────

/// How HEAD moves for a history step.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MoveMode {
    /// Only the ref moves (`reset --soft`): index and work tree stay.
    Soft,
    /// `reset --mixed`.
    Mixed,
    /// `reset --keep` on a clean work tree.
    Keep,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Step {
    /// HEAD (on `branch`, or detached) moved from `from` to `to`.
    Move {
        branch: Option<String>,
        from: Option<String>,
        to: Option<String>,
        mode: MoveMode,
    },
    /// HEAD switched (checkout).
    Switch { from: Head, to: Head },
    /// A ref (full name) went from one value to another (None = absent).
    /// `config` holds `branch.<name>.*` captured when a branch was deleted.
    Ref {
        name: String,
        from: Option<String>,
        to: Option<String>,
        #[serde(default)]
        config: Vec<(String, String)>,
    },
    /// Branch renamed (short names).
    Rename {
        from: String,
        to: String,
        sha: String,
    },
    /// A stash entry was dropped (`sha`, reflog message).
    StashDrop { sha: String, message: String },
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Dir {
    Undo,
    Redo,
}

fn pick<T>(dir: Dir, from: T, to: T) -> (T, T) {
    // (state expected now, state to go to)
    match dir {
        Dir::Undo => (to, from),
        Dir::Redo => (from, to),
    }
}

impl Step {
    /// Why this step cannot be applied in `dir` right now. `full` also checks
    /// the (slower) work tree.
    fn check(
        &self,
        root: &Path,
        dir: Dir,
        full: bool,
        switch_to: Option<&Head>,
    ) -> Result<(), RpcError> {
        match self {
            Step::Move {
                branch,
                from,
                to,
                mode,
            } => {
                let (expect, _) = pick(dir, from, to);
                let now = head(root)?;
                let want = Head {
                    branch: branch.clone(),
                    sha: expect.clone(),
                };
                if now != want {
                    return Err(conflict(format!(
                        "HEAD moved since then (expected {}, now {}); undoing would lose that work",
                        want.describe(),
                        now.describe()
                    )));
                }
                if full && *mode == MoveMode::Keep && dirty(root)? {
                    return Err(conflict(
                        "the work tree has changes; commit, stash or discard them first",
                    ));
                }
                Ok(())
            }
            Step::Switch { from, to } => {
                let (expect, target) = pick(dir, from, to);
                let now = head(root)?;
                if &now != expect {
                    return Err(conflict(format!(
                        "HEAD moved since then (expected {}, now {})",
                        expect.describe(),
                        now.describe()
                    )));
                }
                if target.sha.is_none() {
                    return Err(conflict("cannot switch back to a branch with no commits"));
                }
                Ok(())
            }
            Step::Ref { name, from, to, .. } => {
                let (expect, target) = pick(dir, from, to);
                let now = rev(root, name)?;
                if &now != expect {
                    let what = name
                        .strip_prefix("refs/heads/")
                        .map(|b| format!("branch {b}"))
                        .or_else(|| name.strip_prefix("refs/tags/").map(|t| format!("tag {t}")))
                        .unwrap_or_else(|| name.clone());
                    return Err(conflict(match (&now, expect) {
                        (Some(_), None) => format!("{what} exists again"),
                        (None, Some(_)) => format!("{what} is gone"),
                        _ => format!("{what} moved since then"),
                    }));
                }
                if let Some(t) = target {
                    if rev(root, &format!("{t}^{{object}}"))?.is_none() {
                        return Err(conflict(format!(
                            "commit {} is no longer in the repository",
                            short(t)
                        )));
                    }
                }
                if target.is_none() && name.starts_with("refs/heads/") {
                    let h = match switch_to {
                        Some(h) => h.clone(),
                        None => head(root)?,
                    };
                    if h.branch.as_deref() == name.strip_prefix("refs/heads/") {
                        return Err(conflict(format!(
                            "{} is checked out",
                            &name["refs/heads/".len()..]
                        )));
                    }
                }
                // deleting or moving a branch under another worktree breaks that one
                let branch = name.strip_prefix("refs/heads/").filter(|_| now.is_some());
                if let Some(b) = branch {
                    let elsewhere = worktree::list(root, Some(root))?
                        .into_iter()
                        .find(|w| !w.is_current && w.branch.as_deref() == Some(b));
                    if let Some(w) = elsewhere {
                        return Err(conflict(format!("{b} is checked out in {}", w.path)));
                    }
                }
                Ok(())
            }
            Step::Rename { from, to, sha } => {
                // undo renames `to` back to `from`
                let (old, new) = pick(dir, from, to);
                if rev(root, &format!("refs/heads/{old}"))?.as_deref() != Some(sha.as_str()) {
                    return Err(conflict(format!("branch {old} moved or is gone")));
                }
                if rev(root, &format!("refs/heads/{new}"))?.is_some() {
                    return Err(conflict(format!("a branch {new} exists again")));
                }
                Ok(())
            }
            Step::StashDrop { sha, .. } => {
                let present = stash_list(root)?.iter().any(|(s, _)| s == sha);
                match dir {
                    Dir::Undo if present => Err(conflict("that stash is already back")),
                    Dir::Undo if rev(root, &format!("{sha}^{{commit}}"))?.is_none() => {
                        Err(conflict("the dropped stash is no longer in the repository"))
                    }
                    Dir::Redo if !present => Err(conflict("that stash is gone")),
                    _ => Ok(()),
                }
            }
        }
    }

    fn apply(&mut self, root: &Path, dir: Dir, why: &str) -> Result<(), RpcError> {
        let reflog = format!("ratatosk: {why}");
        match self {
            Step::Move {
                branch,
                from,
                to,
                mode,
            } => {
                let (expect, target) = pick(dir, from.clone(), to.clone());
                match mode {
                    MoveMode::Soft => {
                        let mut c = git::cmd(root);
                        c.args(["update-ref", "-m", &reflog]);
                        let name = match branch {
                            Some(b) => format!("refs/heads/{b}"),
                            None => {
                                c.arg("--no-deref");
                                "HEAD".to_string()
                            }
                        };
                        match (&target, &expect) {
                            (Some(t), Some(e)) => c.args([&name, t, e]),
                            (Some(t), None) => c.args([&name, t, &zero(t)]),
                            (None, Some(e)) => c.args(["-d", &name, e]),
                            (None, None) => return Ok(()),
                        };
                        git::run_ok(&mut c, "update-ref")?;
                    }
                    MoveMode::Mixed | MoveMode::Keep => {
                        let t =
                            target.ok_or_else(|| conflict("there is no commit to go back to"))?;
                        let flag = if *mode == MoveMode::Mixed {
                            "--mixed"
                        } else {
                            "--keep"
                        };
                        let out = git::run(
                            git::cmd(root)
                                .env("GIT_REFLOG_ACTION", &reflog)
                                .args(["reset", "-q", flag, &t, "--"]),
                        )?;
                        if !out.ok() && !(flag == "--mixed" && out.status.code() == Some(1)) {
                            return Err(git::git_failed("reset", &out));
                        }
                    }
                }
            }
            Step::Switch { from, to } => {
                let (_, target) = pick(dir, from, to);
                let mut c = git::cmd(root);
                match (&target.branch, &target.sha) {
                    (Some(b), _) => c.args(["checkout", "-q", b, "--"]),
                    (None, Some(s)) => c.args(["checkout", "-q", "--detach", s, "--"]),
                    (None, None) => return Ok(()),
                };
                git::run_ok(&mut c, "checkout")?;
            }
            Step::Ref {
                name,
                from,
                to,
                config,
            } => {
                let (expect, target) = pick(dir, from.clone(), to.clone());
                let branch = name.strip_prefix("refs/heads/").map(str::to_string);
                let mut c = git::cmd(root);
                c.args(["update-ref", "-m", &reflog]);
                match (&target, &expect) {
                    (Some(t), Some(e)) => c.args([name.as_str(), t, e]),
                    (Some(t), None) => c.args([name.as_str(), t, &zero(t)]),
                    (None, Some(e)) => {
                        if let Some(b) = &branch {
                            *config = branch_config(root, b);
                        }
                        c.args(["-d", name.as_str(), e])
                    }
                    (None, None) => return Ok(()),
                };
                git::run_ok(&mut c, "update-ref")?;
                if let Some(b) = &branch {
                    if target.is_none() {
                        let _ = git::run(
                            git::cmd(root)
                                .args(["config", "--local", "--remove-section"])
                                .arg(format!("branch.{b}")),
                        );
                    } else {
                        for (k, v) in config.iter() {
                            let _ =
                                git::run(git::cmd(root).args(["config", "--local", "--add", k, v]));
                        }
                    }
                }
            }
            Step::Rename { from, to, .. } => {
                let (old, new) = pick(dir, from.as_str(), to.as_str());
                git::run_ok(git::cmd(root).args(["branch", "-m", old, new]), "branch")?;
            }
            Step::StashDrop { sha, message } => match dir {
                Dir::Undo => {
                    git::run_ok(
                        git::cmd(root).args(["stash", "store", "-m", message, sha]),
                        "stash store",
                    )?;
                }
                Dir::Redo => {
                    let i = stash_list(root)?
                        .iter()
                        .position(|(s, _)| s == sha)
                        .ok_or_else(|| conflict("that stash is gone"))?;
                    git::run_ok(
                        git::cmd(root).args(["stash", "drop", "-q", &format!("stash@{{{i}}}")]),
                        "stash drop",
                    )?;
                }
            },
        }
        Ok(())
    }
}

// ───────────────────────── journal ─────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Entry {
    id: u64,
    kind: UndoKind,
    label: String,
    #[serde(default)]
    detail: Option<String>,
    time: i64,
    steps: Vec<Step>,
}

/// A merge-like operation stopped on conflicts, waiting to be finished.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pending {
    kind: UndoKind,
    label: String,
    #[serde(default)]
    detail: Option<String>,
    head: Head,
}

/// What a gitflow finish that stopped halfway already did; finishing the same
/// branch again continues from it, so one undo entry covers all of it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlowProgress {
    pub branch: String,
    pub steps: Vec<Step>,
    /// Branches whose merge stopped on conflicts, with their commit before it.
    #[serde(default)]
    pub stopped: Vec<(String, String)>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Data {
    version: u32,
    next_id: u64,
    undo: Vec<Entry>,
    redo: Vec<Entry>,
    #[serde(default)]
    pending: Option<Pending>,
    #[serde(default)]
    flow: Option<FlowProgress>,
}

pub struct Journal {
    path: PathBuf,
    data: Data,
}

impl Journal {
    /// Loads `<git dir>/ratatosk-undo.json`, else the journal Strata left (the next save writes
    /// ours; the old file is left alone). Empty when missing or unreadable.
    pub fn load(git_dir: &Path) -> Mutex<Journal> {
        let path = git_dir.join(FILE);
        let data = std::fs::read(&path)
            .or_else(|_| std::fs::read(git_dir.join(LEGACY_FILE)))
            .ok()
            .and_then(|raw| serde_json::from_slice::<Data>(&raw).ok())
            .filter(|d| d.version == FILE_VERSION)
            .unwrap_or_default();
        Mutex::new(Journal { path, data })
    }

    fn save(&mut self) {
        self.data.version = FILE_VERSION;
        let Ok(raw) = serde_json::to_vec(&self.data) else {
            return;
        };
        let tmp = self.path.with_extension("json.tmp");
        // memory still has it if the repository is read-only
        if std::fs::write(&tmp, raw).is_ok() && std::fs::rename(&tmp, &self.path).is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
    }

    fn push(&mut self, kind: UndoKind, label: String, detail: Option<String>, steps: Vec<Step>) {
        if steps.is_empty() {
            return;
        }
        self.data.next_id += 1;
        self.data.undo.push(Entry {
            id: self.data.next_id,
            kind,
            label,
            detail,
            time: now(),
            steps,
        });
        let over = self.data.undo.len().saturating_sub(MAX_ENTRIES);
        self.data.undo.drain(..over);
        self.data.redo.clear();
        self.save();
    }
}

fn entry_info(root: &Path, e: &Entry, dir: Dir) -> UndoEntry {
    UndoEntry {
        id: e.id,
        label: e.label.clone(),
        kind: e.kind,
        time: e.time,
        detail: e.detail.clone(),
        blocked: check_all(root, e, dir, false).err().map(|e| e.message),
    }
}

fn check_all(root: &Path, e: &Entry, dir: Dir, full: bool) -> Result<(), RpcError> {
    // a switch in the same entry happens first when undoing, so a branch it
    // leaves is not "checked out" any more by the time it is deleted
    let switch_to = e.steps.iter().find_map(|s| match s {
        Step::Switch { from, to } => Some(pick(dir, from, to).1.clone()),
        _ => None,
    });
    match dir {
        Dir::Undo => e
            .steps
            .iter()
            .rev()
            .try_for_each(|s| s.check(root, dir, full, switch_to.as_ref())),
        Dir::Redo => e
            .steps
            .iter()
            .try_for_each(|s| s.check(root, dir, full, switch_to.as_ref())),
    }
}

/// `UndoInfo`.
pub fn info(
    journal: &Mutex<Journal>,
    root: &Path,
    git_dir: &Path,
) -> (Option<UndoEntry>, Option<UndoEntry>) {
    let j = journal.lock().unwrap();
    let busy = status::operation(git_dir);
    let mk = |e: &Entry, dir| {
        let mut i = entry_info(root, e, dir);
        if let Some(op) = &busy {
            i.blocked = Some(format!("a {op} is in progress"));
        }
        i
    };
    (
        j.data.undo.last().map(|e| mk(e, Dir::Undo)),
        j.data.redo.last().map(|e| mk(e, Dir::Redo)),
    )
}

fn step_back(
    journal: &Mutex<Journal>,
    root: &Path,
    git_dir: &Path,
    id: u64,
    dir: Dir,
) -> Result<Option<String>, RpcError> {
    let mut j = journal.lock().unwrap();
    let verb = if dir == Dir::Undo { "undo" } else { "redo" };
    let stack = match dir {
        Dir::Undo => &j.data.undo,
        Dir::Redo => &j.data.redo,
    };
    let top = stack
        .last()
        .ok_or_else(|| bad(format!("nothing to {verb}")))?;
    if top.id != id {
        return Err(conflict(format!(
            "The {verb} history changed; refresh and try again."
        )));
    }
    if let Some(op) = status::operation(git_dir) {
        return Err(conflict(format!(
            "a {op} is in progress; finish or abort it first"
        )));
    }
    check_all(root, top, dir, true).map_err(|e| RpcError {
        code: e.code,
        message: format!("Cannot {verb} \"{}\": {}", top.label, e.message),
    })?;
    let mut entry = match dir {
        Dir::Undo => j.data.undo.pop(),
        Dir::Redo => j.data.redo.pop(),
    }
    .expect("checked above");
    let why = format!("{verb} {}", entry.label);
    let n = entry.steps.len();
    let order: Vec<usize> = match dir {
        Dir::Undo => (0..n).rev().collect(),
        Dir::Redo => (0..n).collect(),
    };
    for (done, i) in order.into_iter().enumerate() {
        if let Err(e) = entry.steps[i].apply(root, dir, &why) {
            // a half-applied entry cannot be replayed safely: drop it
            j.save();
            let note = if done > 0 { " (partly done)" } else { "" };
            return Err(RpcError {
                code: e.code,
                message: format!("{verb} of \"{}\" failed{note}\n{}", entry.label, e.message),
            });
        }
    }
    let label = entry.label.clone();
    match dir {
        Dir::Undo => j.data.redo.push(entry),
        Dir::Redo => j.data.undo.push(entry),
    }
    j.save();
    Ok(Some(match dir {
        Dir::Undo => format!("Undid: {label}"),
        Dir::Redo => format!("Redid: {label}"),
    }))
}

pub fn undo(
    journal: &Mutex<Journal>,
    root: &Path,
    git_dir: &Path,
    id: u64,
) -> Result<Option<String>, RpcError> {
    step_back(journal, root, git_dir, id, Dir::Undo)
}

pub fn redo(
    journal: &Mutex<Journal>,
    root: &Path,
    git_dir: &Path,
    id: u64,
) -> Result<Option<String>, RpcError> {
    step_back(journal, root, git_dir, id, Dir::Redo)
}

// ───────────────────────── recording ─────────────────────────

/// Journals an operation that records its own steps (gitflow). Call with
/// the write lock held, after the operation succeeded.
pub fn record(
    journal: &Mutex<Journal>,
    kind: UndoKind,
    label: String,
    detail: Option<String>,
    steps: Vec<Step>,
) {
    journal.lock().unwrap().push(kind, label, detail, steps);
}

/// Takes what an earlier, interrupted finish of `branch` did, without the
/// refs that are back where they were.
pub fn take_flow(
    journal: &Mutex<Journal>,
    root: &Path,
    branch: &str,
) -> Result<FlowProgress, RpcError> {
    let mut progress = {
        let mut j = journal.lock().unwrap();
        match j.data.flow.take_if(|f| f.branch == branch) {
            Some(f) => f,
            None => return Ok(FlowProgress::default()),
        }
    };
    let mut kept = Vec::new();
    for step in progress.steps {
        let back = match &step {
            Step::Ref { name, from, .. } => rev(root, name)? == *from,
            _ => false,
        };
        if !back {
            kept.push(step);
        }
    }
    progress.steps = kept;
    Ok(progress)
}

pub fn keep_flow(journal: &Mutex<Journal>, progress: FlowProgress) {
    let mut j = journal.lock().unwrap();
    j.data.flow = Some(progress);
    j.save();
}

/// Journals a finished gitflow finish. The commits that concluded its merges
/// are part of it, so their own entries on top of the stack go.
pub fn record_flow_finish(
    journal: &Mutex<Journal>,
    label: String,
    detail: Option<String>,
    steps: Vec<Step>,
) {
    let mut j = journal.lock().unwrap();
    let covered = |e: &Entry| match e.steps.as_slice() {
        [Step::Move {
            branch: Some(b),
            from,
            to,
            ..
        }] => steps.iter().any(|s| {
            matches!(s, Step::Ref { name, from: f, to: t, .. }
                if name.strip_prefix("refs/heads/") == Some(b) && f == from && t == to)
        }),
        _ => false,
    };
    while j.data.undo.last().is_some_and(covered) {
        j.data.undo.pop();
    }
    j.push(UndoKind::FlowFinish, label, detail, steps);
}

/// What a journaled request looked like before it ran.
pub struct Prep {
    kind: Option<UndoKind>,
    label: String,
    detail: Option<String>,
    head: Head,
    extra: Extra,
}

enum Extra {
    None,
    Reset(ResetMode),
    /// Local branch names before a checkout (to spot a created tracking branch).
    Branches(Vec<String>),
    Branch {
        name: String,
        sha: String,
        config: Vec<(String, String)>,
    },
    Rename {
        from: String,
        to: String,
        sha: String,
    },
    Stash {
        sha: String,
        message: String,
    },
    Tag(String),
    TagDeleted {
        name: String,
        obj: String,
    },
    Operation(OperationAction),
    CreateBranch {
        name: String,
        checkout: bool,
    },
}

fn local_branches(root: &Path) -> Vec<String> {
    git::run(git::read_cmd(root).args(["for-each-ref", "--format=%(refname:short)", "refs/heads"]))
        .ok()
        .filter(|o| o.ok())
        .map(|o| {
            String::from_utf8_lossy(&o.stdout)
                .lines()
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

/// Captures the state a journaled request needs before it runs (None for
/// requests that are not journaled). Call with the write lock held.
pub fn prepare(root: &Path, req: &Request) -> Option<Prep> {
    use Request as R;
    let (kind, label, detail, extra) = match req {
        R::Commit { amend, .. } => (
            if *amend {
                UndoKind::Amend
            } else {
                UndoKind::Commit
            },
            if *amend { "Amend commit" } else { "Commit" }.to_string(),
            None,
            Extra::None,
        ),
        R::Checkout { branch } => (
            UndoKind::Checkout,
            format!("Check out {branch}"),
            Some(branch.clone()),
            Extra::Branches(local_branches(root)),
        ),
        R::CreateBranch { name, checkout, .. } => (
            UndoKind::CreateBranch,
            format!("Create branch {name}"),
            Some(name.clone()),
            Extra::CreateBranch {
                name: name.clone(),
                checkout: *checkout,
            },
        ),
        R::DeleteBranch { name, .. } => {
            check_rev("branch", name).ok()?;
            let sha = rev(root, &format!("refs/heads/{name}")).ok()??;
            (
                UndoKind::DeleteBranch,
                format!("Delete branch {name}"),
                Some(name.clone()),
                Extra::Branch {
                    name: name.clone(),
                    sha,
                    config: branch_config(root, name),
                },
            )
        }
        R::RenameBranch { from, to } => {
            check_rev("branch", from).ok()?;
            let sha = rev(root, &format!("refs/heads/{from}")).ok()??;
            (
                UndoKind::RenameBranch,
                format!("Rename branch {from} to {to}"),
                Some(to.clone()),
                Extra::Rename {
                    from: from.clone(),
                    to: to.clone(),
                    sha,
                },
            )
        }
        R::Reset { target, mode } => (
            UndoKind::Reset,
            format!("Reset to {}", short(target)),
            Some(target.clone()),
            Extra::Reset(*mode),
        ),
        R::ApplyPatch {
            mode: PatchMode::Am,
            ..
        } => (
            UndoKind::ApplyPatch,
            "Apply patch".to_string(),
            None,
            Extra::None,
        ),
        R::Merge { branch, .. } => (
            UndoKind::Merge,
            format!("Merge {branch}"),
            Some(branch.clone()),
            Extra::None,
        ),
        R::CherryPick { sha } => (
            UndoKind::CherryPick,
            format!("Cherry-pick {}", short(sha)),
            Some(sha.clone()),
            Extra::None,
        ),
        R::Revert { sha } => (
            UndoKind::Revert,
            format!("Revert {}", short(sha)),
            Some(sha.clone()),
            Extra::None,
        ),
        R::Rebase { onto } => (
            UndoKind::Rebase,
            format!("Rebase onto {onto}"),
            Some(onto.clone()),
            Extra::None,
        ),
        R::RebaseInteractive { onto, .. } => (
            UndoKind::InteractiveRebase,
            format!("Interactive rebase onto {onto}"),
            Some(onto.clone()),
            Extra::None,
        ),
        R::StashDrop { index, .. } => {
            let (sha, message) = stash_list(root).ok()?.get(*index as usize)?.clone();
            (
                UndoKind::StashDrop,
                format!("Drop stash@{{{index}}}"),
                Some(message.clone()),
                Extra::Stash { sha, message },
            )
        }
        R::CreateTag { name, .. } => (
            UndoKind::CreateTag,
            format!("Create tag {name}"),
            Some(name.clone()),
            Extra::Tag(name.clone()),
        ),
        R::DeleteTag { name } => {
            check_rev("tag", name).ok()?;
            let obj = rev(root, &format!("refs/tags/{name}")).ok()??;
            (
                UndoKind::DeleteTag,
                format!("Delete tag {name}"),
                Some(name.clone()),
                Extra::TagDeleted {
                    name: name.clone(),
                    obj,
                },
            )
        }
        R::Operation { action } => {
            return Some(Prep {
                kind: None,
                label: String::new(),
                detail: None,
                head: head(root).ok()?,
                extra: Extra::Operation(*action),
            })
        }
        _ => return None,
    };
    Some(Prep {
        kind: Some(kind),
        label,
        detail,
        head: head(root).ok()?,
        extra,
    })
}

/// Whether the operation in progress is the one `p` was kept for. It is not
/// when that one was finished or aborted elsewhere (a terminal).
fn still_pending(p: &Pending, root: &Path, git_dir: &Path) -> bool {
    let op = status::operation(git_dir);
    let same_kind = match p.kind {
        UndoKind::Merge => op.as_deref() == Some("merge"),
        UndoKind::CherryPick => op.as_deref() == Some("cherry-pick"),
        UndoKind::Revert => op.as_deref() == Some("revert"),
        // HEAD moves along with each applied patch; git keeps where it started
        UndoKind::ApplyPatch => {
            return op.as_deref() == Some("am")
                && rev(root, "ORIG_HEAD").is_ok_and(|o| o.is_some() && o == p.head.sha);
        }
        _ => {
            // HEAD moves along during a rebase; git keeps where it started
            return op.as_deref() == Some("rebase")
                && ["rebase-merge", "rebase-apply"].iter().any(|d| {
                    std::fs::read_to_string(git_dir.join(d).join("orig-head"))
                        .is_ok_and(|s| p.head.sha.as_deref() == Some(s.trim()))
                });
        }
    };
    same_kind && head(root).is_ok_and(|h| h == p.head)
}

/// Forgets a pending operation that is over, before a request that would
/// journal its own work from where that operation started.
pub fn drop_stale_pending(journal: &Mutex<Journal>, root: &Path, git_dir: &Path, req: &Request) {
    if !matches!(req, Request::Commit { .. } | Request::Operation { .. }) {
        return;
    }
    let mut j = journal.lock().unwrap();
    if let Some(p) = &j.data.pending {
        if !still_pending(p, root, git_dir) {
            j.data.pending = None;
            j.save();
        }
    }
}

fn is_merge_like(k: UndoKind) -> bool {
    matches!(
        k,
        UndoKind::Merge
            | UndoKind::CherryPick
            | UndoKind::Revert
            | UndoKind::Rebase
            | UndoKind::InteractiveRebase
            | UndoKind::ApplyPatch
    )
}

/// A pending merge-like operation that is now over: journal it from where
/// it started to where HEAD is now.
fn settle_pending(j: &mut Journal, root: &Path, git_dir: &Path, finished: bool) {
    if status::operation(git_dir).is_some() {
        return;
    }
    let Some(p) = j.data.pending.take() else {
        return;
    };
    j.save();
    if !finished {
        return;
    }
    let Ok(now) = head(root) else { return };
    if now.branch == p.head.branch && now.sha != p.head.sha && now.sha.is_some() {
        j.push(
            p.kind,
            p.label,
            p.detail,
            vec![Step::Move {
                branch: now.branch.clone(),
                from: p.head.sha,
                to: now.sha,
                mode: MoveMode::Keep,
            }],
        );
    }
}

/// Records what a journaled request did. Call with the write lock held,
/// right after the request ran.
pub fn finish(
    journal: &Mutex<Journal>,
    root: &Path,
    git_dir: &Path,
    prep: Option<Prep>,
    result: &Result<Option<String>, RpcError>,
) {
    let Some(mut prep) = prep else { return };
    let mut j = journal.lock().unwrap();
    if let Extra::Operation(action) = prep.extra {
        settle_pending(
            &mut j,
            root,
            git_dir,
            action != OperationAction::Abort && result.is_ok(),
        );
        return;
    }
    let Some(mut kind) = prep.kind else { return };
    if let Err(e) = result {
        if is_merge_like(kind)
            && e.code == ErrorCode::Conflict
            && status::operation(git_dir).is_some()
        {
            j.data.pending = Some(Pending {
                kind,
                label: prep.label,
                detail: prep.detail,
                head: prep.head,
            });
            j.save();
        }
        return;
    }
    // a commit that concludes a merge (etc.) stopped on conflicts
    if matches!(kind, UndoKind::Commit) && j.data.pending.is_some() {
        settle_pending(&mut j, root, git_dir, true);
        return;
    }
    let Ok(after) = head(root) else { return };
    let before = prep.head;
    let moved = |mode| {
        (after.sha != before.sha && after.branch == before.branch).then(|| {
            vec![Step::Move {
                branch: before.branch.clone(),
                from: before.sha.clone(),
                to: after.sha.clone(),
                mode,
            }]
        })
    };
    let summary = || -> Option<String> {
        let out =
            git::run(git::read_cmd(root).args(["log", "-1", "--format=%s", "HEAD", "--"])).ok()?;
        out.ok()
            .then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
    };
    let mut detail = prep.detail;
    let steps: Option<Vec<Step>> = match prep.extra {
        // This commit concluded a merge that is not pending here (a pull's, a
        // terminal's). Taking back only the commit would forget the merge and
        // the next commit would lose its other parent, so undo the merge.
        Extra::None
            if kind == UndoKind::Commit && rev(root, "HEAD^2").is_ok_and(|p| p.is_some()) =>
        {
            (kind, prep.label) = (UndoKind::Merge, "Merge".into());
            detail = summary();
            moved(MoveMode::Keep)
        }
        Extra::None if matches!(kind, UndoKind::Commit | UndoKind::Amend) => {
            detail = summary();
            moved(MoveMode::Soft)
        }
        Extra::None => moved(MoveMode::Keep),
        Extra::Reset(mode) => moved(match mode {
            ResetMode::Soft => MoveMode::Soft,
            ResetMode::Mixed => MoveMode::Mixed,
            ResetMode::Hard => MoveMode::Keep,
        }),
        Extra::Branches(before_branches) => {
            if after == before {
                None
            } else {
                let mut steps = Vec::new();
                if let Some(b) = &after.branch {
                    if !before_branches.contains(b) {
                        steps.push(Step::Ref {
                            name: format!("refs/heads/{b}"),
                            from: None,
                            to: after.sha.clone(),
                            config: Vec::new(),
                        });
                    }
                }
                steps.push(Step::Switch {
                    from: before.clone(),
                    to: after.clone(),
                });
                Some(steps)
            }
        }
        Extra::CreateBranch { name, checkout } => rev(root, &format!("refs/heads/{name}"))
            .ok()
            .flatten()
            .map(|sha| {
                let mut steps = vec![Step::Ref {
                    name: format!("refs/heads/{name}"),
                    from: None,
                    to: Some(sha),
                    config: Vec::new(),
                }];
                if checkout && after != before {
                    steps.push(Step::Switch {
                        from: before.clone(),
                        to: after.clone(),
                    });
                }
                steps
            }),
        Extra::Branch { name, sha, config } => Some(vec![Step::Ref {
            name: format!("refs/heads/{name}"),
            from: Some(sha),
            to: None,
            config,
        }]),
        Extra::Rename { from, to, sha } => Some(vec![Step::Rename { from, to, sha }]),
        Extra::Stash { sha, message } => Some(vec![Step::StashDrop { sha, message }]),
        Extra::Tag(name) => rev(root, &format!("refs/tags/{name}"))
            .ok()
            .flatten()
            .map(|obj| {
                vec![Step::Ref {
                    name: format!("refs/tags/{name}"),
                    from: None,
                    to: Some(obj),
                    config: Vec::new(),
                }]
            }),
        Extra::TagDeleted { name, obj } => Some(vec![Step::Ref {
            name: format!("refs/tags/{name}"),
            from: Some(obj),
            to: None,
            config: Vec::new(),
        }]),
        Extra::Operation(_) => None,
    };
    if let Some(steps) = steps {
        j.push(kind, prep.label, detail, steps);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn steps_round_trip_through_json() {
        let s = vec![
            Step::Move {
                branch: Some("main".into()),
                from: None,
                to: Some("a".repeat(40)),
                mode: MoveMode::Soft,
            },
            Step::Ref {
                name: "refs/heads/x".into(),
                from: Some("b".repeat(40)),
                to: None,
                config: vec![("branch.x.remote".into(), "origin".into())],
            },
        ];
        let v = serde_json::to_string(&s).unwrap();
        assert!(v.contains("\"op\":\"move\""), "{v}");
        let back: Vec<Step> = serde_json::from_str(&v).unwrap();
        assert_eq!(back, s);
    }

    #[test]
    fn journal_caps_and_clears_redo() {
        let dir = tempfile::tempdir().unwrap();
        let j = Journal::load(dir.path());
        let mut j = j.lock().unwrap();
        j.data.redo.push(Entry {
            id: 99,
            kind: UndoKind::Commit,
            label: "x".into(),
            detail: None,
            time: 0,
            steps: vec![],
        });
        for _ in 0..(MAX_ENTRIES + 5) {
            j.push(
                UndoKind::CreateTag,
                "t".into(),
                None,
                vec![Step::Rename {
                    from: "a".into(),
                    to: "b".into(),
                    sha: "c".into(),
                }],
            );
        }
        assert_eq!(j.data.undo.len(), MAX_ENTRIES);
        assert!(j.data.redo.is_empty());
        let reloaded = Journal::load(dir.path());
        let reloaded = reloaded.lock().unwrap();
        assert_eq!(reloaded.data.undo.len(), MAX_ENTRIES);
        assert_eq!(reloaded.data.next_id, (MAX_ENTRIES + 5) as u64);
    }

    #[test]
    fn journal_left_by_strata_is_read_and_kept() {
        let dir = tempfile::tempdir().unwrap();
        {
            let j = Journal::load(dir.path());
            let mut j = j.lock().unwrap();
            j.push(
                UndoKind::CreateTag,
                "t".into(),
                None,
                vec![Step::Rename {
                    from: "a".into(),
                    to: "b".into(),
                    sha: "c".into(),
                }],
            );
        }
        std::fs::rename(dir.path().join(FILE), dir.path().join(LEGACY_FILE)).unwrap();
        let j = Journal::load(dir.path());
        let mut j = j.lock().unwrap();
        assert_eq!(j.data.undo.len(), 1);
        j.save();
        assert!(dir.path().join(FILE).is_file());
        assert!(dir.path().join(LEGACY_FILE).is_file());
    }
}
