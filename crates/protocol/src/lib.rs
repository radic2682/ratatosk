//! Wire contract between the desktop app and `ratatosk serve` on the remote host.
//!
//! Transport: the server's stdin/stdout, carried by one `ssh` process. No ports.
//! Framing: 4-byte little-endian length, then that many bytes of UTF-8 JSON.
//! The app sends [`ClientMsg`] frames; the server sends [`ServerMsg`] frames.
//! The server writes its [`ServerMsg::Hello`] first, before reading anything.
//! The server exits when stdin hits EOF.
//!
//! JSON shape: enums are internally tagged with `"type"`, fields are camelCase.
//! The frontend receives these same JSON shapes through Tauri, so keep
//! `app/src/protocol.ts` in sync with this file.

use serde::{Deserialize, Serialize};
use std::io::{self, Read, Write};

mod reflog;
pub use reflog::*;

/// Bump on any breaking change to the types below.
pub const PROTOCOL_VERSION: u32 = 1;
/// `Hello.features`. `mergeModes`: `Merge.mode` is honored (an older server would silently do a
/// plain merge for squash). `patches`: `FormatPatch` and `ApplyPatch`.
pub const FEATURES: &[&str] = &["mergeModes", "patches"];

/// [`FEATURES`] as `Hello` carries them.
pub fn features() -> Vec<String> {
    FEATURES.iter().map(|f| f.to_string()).collect()
}
/// The reserved connection target for repositories on the computer the app runs on.
/// An ssh alias or `user@host` can never start with `:`, so it cannot collide with a host.
/// The UI mirrors it in `app/src/protocol.ts`.
pub const LOCAL_TARGET: &str = ":local";
/// Largest frame either side accepts (64 MiB).
pub const MAX_FRAME: usize = 64 * 1024 * 1024;

// ───────────────────────── envelopes ─────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ClientMsg {
    Request {
        id: u64,
        req: Request,
    },
    /// Best effort: stops streaming work (fetch/pull/push) for that id.
    Cancel {
        id: u64,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum ServerMsg {
    Hello {
        server_version: String,
        protocol: u32,
        pid: u32,
        arch: String,
        /// Requests and fields this server understands beyond protocol 1 (see [`FEATURES`]).
        /// An older server leaves it out; the UI then does not offer them.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        features: Vec<String>,
    },
    Response {
        id: u64,
        result: RpcResult,
    },
    /// Pushed without a request: something changed in the open repo.
    Event {
        event: Event,
    },
    /// Output line of a long-running git command (fetch/pull/push/merge).
    Progress {
        id: u64,
        line: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
// One per frame, moved once: boxing the answer would buy nothing.
#[allow(clippy::large_enum_variant)]
pub enum RpcResult {
    Ok { value: Response },
    Err { error: RpcError },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, thiserror::Error)]
#[serde(rename_all = "camelCase")]
#[error("{code:?}: {message}")]
pub struct RpcError {
    pub code: ErrorCode,
    /// Human-readable; for git failures this is git's stderr.
    pub message: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ErrorCode {
    NoRepo,
    NotARepo,
    NotFound,
    GitFailed,
    Conflict,
    BadRequest,
    Cancelled,
    Internal,
    /// Sent by the app itself (never by the server) when the session is gone.
    Disconnected,
}

// ───────────────────────── requests ─────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Request {
    Ping,
    /// Home directory and a few handy starting points for the repo picker.
    Home,
    /// Lists one directory (for picking a repo). `~` expands to $HOME.
    ListDir {
        path: String,
    },
    /// Opens a repo (path may be inside the work tree), loads the commit
    /// graph and starts watching. Replaces any previously open repo.
    OpenRepo {
        path: String,
    },
    Refs,
    /// A page of graph rows, newest first. `offset` counts rows from the top
    /// (row 0 is the newest commit; the work-in-progress row is the
    /// frontend's business, not part of this list).
    Log {
        offset: u32,
        limit: u32,
        /// Ask for the compact graph encoding (see [`GraphRow`]): rows leave
        /// straight pass-through lines out of `down` and the answer carries
        /// `laneColors`. Off (and the answer unchanged) when left out.
        #[serde(default)]
        compact: bool,
    },
    /// Row index of a commit in the current graph, for "jump to".
    FindCommit {
        sha: String,
    },
    /// Matches message/author/sha; returns row indexes, newest first.
    Search {
        query: String,
        limit: u32,
    },
    /// Commits whose diff adds or removes `query` (`git log -S`), or with
    /// `regex` whose added or removed lines match it (`git log -G`, extended
    /// regular expression). Walks the tips of the current graph filter, newest
    /// commit date first; merge commits have no diff and are never listed.
    /// Slow on big repositories: stops after [`CODE_SEARCH_BUDGET`] with what
    /// it found, and `Cancel` stops it. A server without this request answers
    /// BadRequest "cannot decode request".
    SearchCode {
        query: String,
        #[serde(default)]
        regex: bool,
        /// Folds ASCII case only (git runs in the C locale).
        #[serde(default)]
        ignore_case: bool,
        /// Only changes under this file or directory, relative to the root.
        #[serde(default)]
        path: Option<String>,
        limit: u32,
        /// Every local branch, remote branch and tag (and HEAD) instead of the
        /// tips of the graph filter. An older server ignores this and searches
        /// less; the answer's `allRefs` says which was done.
        #[serde(default)]
        all_refs: bool,
    },
    CommitDetail {
        sha: String,
    },
    Status,
    Diff {
        target: DiffTarget,
        path: String,
        /// `git diff -w`. Hunk staging is refused while this is on.
        #[serde(default)]
        ignore_whitespace: bool,
    },
    /// Files changed between two revisions; `to: None` means the work tree.
    Compare {
        from: String,
        to: Option<String>,
    },
    /// Commits that touched one path (follows renames), newest first.
    FileHistory {
        path: String,
        limit: u32,
    },
    /// The reflog of `reference` (`None` = HEAD, else a branch or `refs/…` name), newest
    /// first, at most [`MAX_REFLOG`] entries. A ref without a reflog (bare repository,
    /// `core.logAllRefUpdates` off, unknown name) answers no entries.
    Reflog {
        #[serde(default)]
        reference: Option<String>,
        limit: u32,
    },
    Blame {
        path: String,
        /// None = work tree.
        rev: Option<String>,
    },
    /// Raw file contents, for image diffs and the merge editor. `rev`: None =
    /// work tree, ":" = index, ":1" / ":2" / ":3" = the base / ours / theirs
    /// stage of a conflicted path (NotFound when that stage is absent, e.g.
    /// a file added on one side only), otherwise any revision. Capped at
    /// `max_bytes`.
    ///
    /// Git LFS: when the stored content is an LFS pointer, the answer carries
    /// `lfs` and, unless `raw`, `data` is the real (smudged) content when it
    /// can be had: from the local LFS object store (no git-lfs needed), else
    /// through `git lfs smudge` when git-lfs is installed (may download).
    /// When neither works, `data` is the pointer text and `lfs.smudged` is
    /// false; this never fails because git-lfs is missing.
    Blob {
        rev: Option<String>,
        path: String,
        max_bytes: u32,
        /// Answer LFS pointer files as stored (no smudging).
        #[serde(default)]
        raw: bool,
    },
    Stage {
        paths: Vec<String>,
    },
    Unstage {
        paths: Vec<String>,
    },
    /// Stages (or unstages when `reverse`) one hunk of `Diff` output.
    StageHunk {
        path: String,
        hunk: u32,
        reverse: bool,
        /// `Hunk.id` the client saw; the server refuses with Conflict when the
        /// current hunk at that index has a different id (the diff moved on).
        #[serde(default)]
        hunk_id: Option<String>,
    },
    /// Stages (or unstages when `reverse`) selected lines of one hunk.
    /// `lines` index into `Hunk.lines` of the matching Unstaged/Staged diff.
    StageLines {
        path: String,
        hunk: u32,
        lines: Vec<u32>,
        reverse: bool,
        /// `Hunk.id` the client saw; the server refuses with Conflict when the
        /// current hunk at that index has a different id (the diff moved on).
        #[serde(default)]
        hunk_id: Option<String>,
    },
    /// Throws away work-tree changes (and deletes untracked files) for paths.
    Discard {
        paths: Vec<String>,
    },
    /// Throws away one hunk, or only `lines` of it, from the work tree.
    DiscardHunk {
        path: String,
        hunk: u32,
        #[serde(default)]
        lines: Option<Vec<u32>>,
        /// `Hunk.id` the client saw; the server refuses with Conflict when the
        /// current hunk at that index has a different id (the diff moved on).
        #[serde(default)]
        hunk_id: Option<String>,
    },
    /// Appends a pattern to the repo's .gitignore.
    Ignore {
        pattern: String,
    },
    Commit {
        message: String,
        amend: bool,
        #[serde(default)]
        sign_off: bool,
        /// `--no-verify`: skip pre-commit and commit-msg hooks.
        #[serde(default)]
        no_verify: bool,
        /// Signing: None = whatever the repo config says (`commit.gpgSign`),
        /// Some(true) = `-S` (the configured `user.signingKey`, gpg or ssh
        /// per `gpg.format`), Some(false) = `--no-gpg-sign`. Nothing can be
        /// prompted on the server: a key that needs a passphrase must already
        /// be unlocked in gpg-agent / ssh-agent, else the commit fails with
        /// GitFailed whose first line starts with "signing failed".
        #[serde(default)]
        sign: Option<bool>,
    },
    /// Contents of the file named by `commit.template`, if any.
    CommitTemplate,
    /// Checks out a branch, a tag or a commit (detached for tags/commits).
    Checkout {
        branch: String,
    },
    CherryPick {
        sha: String,
    },
    Revert {
        sha: String,
    },
    Reset {
        target: String,
        mode: ResetMode,
    },
    /// Starts `git bisect`. One side may be left out; bisect then waits for it
    /// (`BisectMark`). Refused while anything is in progress and when tracked
    /// files have uncommitted changes. The state comes back in `Status.bisect`.
    BisectStart {
        /// Commit (sha or ref) that has the bug.
        #[serde(default)]
        bad: Option<String>,
        /// Commits (sha or ref) without it.
        #[serde(default)]
        good: Vec<String>,
    },
    /// Marks a commit (default: HEAD, the one being tested) and lets git check
    /// out the next one.
    BisectMark {
        mark: BisectMarkKind,
        #[serde(default)]
        sha: Option<String>,
    },
    /// `git bisect reset`: back to where bisect started.
    BisectReset,
    /// `git bisect next`: checks out the commit to test again, after a mark
    /// whose checkout was blocked by a file in the way.
    BisectNext,
    /// Abort / continue / skip the merge, rebase, cherry-pick or revert in progress.
    Operation {
        action: OperationAction,
    },
    /// Resolves a conflicted file by taking one side, then stages it.
    ResolveConflict {
        path: String,
        side: ConflictSide,
    },
    Rebase {
        onto: String,
    },
    /// What an interactive rebase of the current branch onto `onto` would
    /// replay: the commits of `onto..HEAD`, oldest first, as `git rebase -i`
    /// lists them (merge commits and commits already in `onto` by patch are
    /// left out). Refused with BadRequest when HEAD is detached or the range
    /// contains merges, unless `keep_merges`: flattening merges silently
    /// would rewrite history the user did not ask about.
    ///
    /// With `keep_merges`, the plan is git's own `git rebase -i
    /// --rebase-merges` todo (obtained without starting a rebase; like a real
    /// rebase it needs a clean work tree, else BadRequest): the answer's
    /// `lines` is the whole todo in order and `commits` lists every commit it
    /// names in todo order, merge commits included (`merge: true`). Merges and
    /// the `label` / `reset` / `merge` / `update-ref` lines are kept verbatim
    /// and cannot be edited.
    RebasePlan {
        onto: String,
        #[serde(default)]
        keep_merges: bool,
    },
    /// Runs `git rebase -i <onto>` with `steps` as the todo list; no editor
    /// ever opens. `steps` must name every commit of the current
    /// `RebasePlan` exactly once, in the new order (else Conflict: the plan
    /// moved on). The first step that is not `drop` cannot be `squash` or
    /// `fixup`. Streams progress. Stops with Conflict on conflicts, leaving
    /// the rebase in progress; `Operation` continue/skip/abort finish it and
    /// keep applying the remaining reword/squash messages.
    ///
    /// With `keep_merges` (`--rebase-merges`, against a `keep_merges` plan):
    /// `steps` name every non-merge commit (merge commits must be left out;
    /// they are replayed as planned). A commit may only move within its
    /// linear segment (`PlanLine.segment`): the segments of `steps`, in
    /// order, must never go back. Within each segment the usual rules apply
    /// (the first non-drop step cannot be squash/fixup). Anything else is
    /// BadRequest.
    RebaseInteractive {
        onto: String,
        steps: Vec<RebaseStep>,
        #[serde(default)]
        keep_merges: bool,
    },
    CreateTag {
        name: String,
        target: String,
        /// Some = annotated tag with this message.
        message: Option<String>,
    },
    DeleteTag {
        name: String,
    },
    /// Pushes a tag, or deletes it on the remote when `delete`.
    PushTag {
        name: String,
        remote: Option<String>,
        #[serde(default)]
        delete: bool,
    },
    AddRemote {
        name: String,
        url: String,
    },
    RemoveRemote {
        name: String,
    },
    RenameRemote {
        from: String,
        to: String,
    },
    SetRemoteUrl {
        name: String,
        url: String,
    },
    /// Hides branches from the graph or shows only some (solo). Empty lists
    /// reset. The server rebuilds and sends RefsChanged.
    SetGraphFilter {
        hidden: Vec<String>,
        solo: Vec<String>,
    },
    /// Row order of the graph for the open repository (for the session, like
    /// the filter; `RepoInfo.order` says which is active). The server rebuilds
    /// and sends RefsChanged.
    SetGraphOrder {
        order: GraphOrder,
    },
    /// Finds git repos under `path`, at most `depth` levels down.
    ScanRepos {
        path: String,
        depth: u32,
    },
    /// `git clone <url> <dir>` on the server (streams progress).
    Clone {
        url: String,
        dir: String,
    },
    /// `git init <path>`.
    Init {
        path: String,
    },
    CreateBranch {
        name: String,
        start: Option<String>,
        checkout: bool,
    },
    DeleteBranch {
        name: String,
        force: bool,
    },
    RenameBranch {
        from: String,
        to: String,
    },
    Merge {
        branch: String,
        /// Left out = a plain `git merge`. A squash leaves HEAD where it is, with the changes
        /// staged and `Status.squash` set. Needs the `mergeModes` feature.
        #[serde(default)]
        mode: MergeMode,
    },
    /// Commits as an mbox of patches (`git format-patch --stdout`), answered with
    /// `Response::Patch`. Without `base`: each of `shas`, in that order. With `base`: `shas`
    /// names one tip and the commits of `base..tip` are exported, oldest first, merges left out.
    /// Merge commits named directly are refused (BadRequest), as is a result over
    /// [`MAX_PATCH`] bytes.
    FormatPatch {
        shas: Vec<String>,
        #[serde(default)]
        base: Option<String>,
    },
    /// Applies a patch given as bytes (base64), at most [`MAX_PATCH`] of them. `am` makes
    /// commits (`git am --3way`); when it stops, the operation "am" is in progress and
    /// `Operation` continue / skip / abort finish it. `apply` only changes files in the work
    /// tree (`git apply`, all or nothing). Journaled for undo only for `am`.
    ApplyPatch {
        data: String,
        #[serde(default)]
        mode: PatchMode,
    },
    Fetch {
        remote: Option<String>,
        /// `--prune`. With `remote: None`, fetches all remotes.
        #[serde(default)]
        prune: bool,
        /// Explicit `[+]<src>:<dst>` refspecs instead of the remote's
        /// configured ones (needs `remote`). Each must pass
        /// [`check_fetch_refspec`]; used to fetch a PR head
        /// (`+refs/pull/7/head:refs/remotes/origin/pr/7`) from the base remote.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        refspecs: Vec<String>,
        /// Nobody asked for this fetch (auto fetch): fail instead of asking
        /// for a password, a passphrase or a host key.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        background: bool,
    },
    Pull {
        #[serde(default)]
        mode: PullMode,
    },
    Push {
        force: bool,
        set_upstream: bool,
        /// Also push tags (`--follow-tags`).
        #[serde(default)]
        tags: bool,
        /// Push this local branch instead of the current one.
        #[serde(default)]
        branch: Option<String>,
    },
    /// Deletes a branch on a remote (`git push <remote> --delete <name>`).
    DeleteRemoteBranch {
        remote: String,
        name: String,
    },
    StashSave {
        message: Option<String>,
        include_untracked: bool,
        /// Stash only these paths.
        #[serde(default)]
        paths: Option<Vec<String>>,
    },
    StashClear,
    StashApply {
        index: u32,
        /// Stash commit the client saw; refused with Conflict if stash@{index} moved.
        #[serde(default)]
        sha: Option<String>,
    },
    StashPop {
        index: u32,
        /// Stash commit the client saw; refused with Conflict if stash@{index} moved.
        #[serde(default)]
        sha: Option<String>,
    },
    StashDrop {
        index: u32,
        /// Stash commit the client saw; refused with Conflict if stash@{index} moved.
        #[serde(default)]
        sha: Option<String>,
    },
    /// The entries `Undo` and `Redo` would act on next (answered with
    /// `Response::Undo`). Ask again after every mutation and `RefsChanged`.
    UndoInfo,
    /// Reverses the newest undoable operation made through Ratatosk. `id` must
    /// be the current undo entry's id, else Conflict. Refused with Conflict
    /// when the repository moved on in a way undoing would clobber (HEAD or
    /// the ref changed since, a dirty work tree for history-moving undos, an
    /// operation in progress).
    Undo {
        id: u64,
    },
    /// Re-applies the newest undone entry; same rules as `Undo`.
    Redo {
        id: u64,
    },
    /// `git submodule update [--init] [--recursive] -- <paths>` (all
    /// submodules when `paths` is empty). Streams progress; may fetch.
    SubmoduleUpdate {
        #[serde(default)]
        paths: Vec<String>,
        #[serde(default)]
        init: bool,
        #[serde(default)]
        recursive: bool,
    },
    /// `git submodule sync [--recursive] -- <paths>`: copies the URLs from
    /// `.gitmodules` into the local config (all when `paths` is empty).
    SubmoduleSync {
        #[serde(default)]
        paths: Vec<String>,
        #[serde(default)]
        recursive: bool,
    },
    /// The repository's worktrees (answered with `Response::Worktrees`).
    /// Open one with `OpenRepo` on its path.
    Worktrees,
    /// `git worktree add`. `path`: absolute, `~/…`, or relative to the open
    /// work tree root (bare repositories: to the git dir). With `new_branch`,
    /// creates branch `branch` (required) at `start` (default HEAD); else
    /// checks out `branch` (an existing branch or any commit-ish), or with
    /// `branch: None` a detached HEAD at `start` (default HEAD).
    WorktreeAdd {
        path: String,
        #[serde(default)]
        branch: Option<String>,
        #[serde(default)]
        new_branch: bool,
        #[serde(default)]
        start: Option<String>,
    },
    /// `git worktree remove [--force] <path>`. The worktree open right now
    /// cannot be removed (BadRequest), nor the main one (git refuses).
    WorktreeRemove {
        path: String,
        #[serde(default)]
        force: bool,
    },
    /// `git worktree prune`: forgets worktrees whose directory is gone.
    WorktreePrune,
    /// Git LFS locks on the remote (`git lfs locks --verify`), answered with
    /// `Response::LfsLocks`. NotFound when git-lfs is not installed or the
    /// remote does not support the locking API.
    LfsLocks,
    /// `git lfs lock <path>`; same NotFound rules as `LfsLocks`.
    LfsLock {
        path: String,
    },
    /// `git lfs unlock [--force] <path>`; same NotFound rules as `LfsLocks`.
    LfsUnlock {
        path: String,
        #[serde(default)]
        force: bool,
    },
    /// Writes a work-tree file (the merge editor's result) and, with
    /// `stage`, stages it (`git add`). The path must stay inside the work
    /// tree: no `..`, no `.git`, and no symlink on the way or at the file
    /// itself. An existing file keeps its mode; missing parent directories
    /// are created. Answers `Done`.
    WriteFile {
        path: String,
        /// The new contents, base64 (standard alphabet, padding optional).
        content_base64: String,
        #[serde(default)]
        stage: bool,
    },
    /// The gitflow setup (answered with `Response::FlowConfig`): Ratatosk's
    /// own `ratatosk.flow.*` config, else an existing git-flow (`gitflow.*`)
    /// setup, else none.
    FlowConfig,
    /// Sets up gitflow without the git-flow tool: stores the branch names
    /// and prefixes in `ratatosk.flow.*` (local git config) and creates
    /// `develop` from `main` when it does not exist (`main` must).
    FlowInit {
        main: String,
        develop: String,
        #[serde(default)]
        prefixes: FlowPrefixes,
    },
    /// Creates and checks out `<prefix><name>`: features and releases start
    /// from develop, hotfixes from main (or from `base` when given).
    /// Journaled for undo (kind `flowStart`).
    FlowStart {
        kind: FlowKind,
        name: String,
        #[serde(default)]
        base: Option<String>,
    },
    /// Finishes `<prefix><name>` with plain git. Feature: merge `--no-ff`
    /// into develop. Release / hotfix: merge `--no-ff` into main, tag it
    /// `<versionTag prefix><name>` (annotated; `tag_message`, default
    /// "Release <name>" / "Hotfix <name>"), then merge `--no-ff` into
    /// develop. Ends on develop; with `delete_branch` the branch is deleted
    /// (`-d`). Needs a clean work tree. Steps already done (branch already
    /// merged, tag already there) are skipped, so after a Conflict (the
    /// merge is left in progress) resolve, commit, and send it again.
    /// Journaled for undo (kind `flowFinish`) when it completes.
    FlowFinish {
        kind: FlowKind,
        name: String,
        #[serde(default)]
        tag_message: Option<String>,
        #[serde(default)]
        delete_branch: bool,
    },
}

/// Gitflow branch kinds.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum FlowKind {
    Feature,
    Release,
    Hotfix,
}

/// Gitflow branch-name prefixes; each left out takes the git-flow default.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct FlowPrefixes {
    /// Default "feature/".
    pub feature: String,
    /// Default "release/".
    pub release: String,
    /// Default "hotfix/".
    pub hotfix: String,
    /// Prepended to release / hotfix names for their tags. Default "".
    pub version_tag: String,
}

impl Default for FlowPrefixes {
    fn default() -> Self {
        FlowPrefixes {
            feature: "feature/".into(),
            release: "release/".into(),
            hotfix: "hotfix/".into(),
            version_tag: String::new(),
        }
    }
}

/// Answer to `FlowConfig`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FlowConfig {
    pub main: String,
    pub develop: String,
    pub prefixes: FlowPrefixes,
    /// "ratatosk" (`ratatosk.flow.*`) or "gitflow" (read from git-flow's config).
    pub source: String,
}

/// One line of an interactive rebase todo list.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RebaseStep {
    /// Full commit id from `RebasePlan`.
    pub sha: String,
    pub action: RebaseAction,
    /// `reword`: the new message (required). `squash`: the message of the
    /// combined commit (optional; the last squash of a run that has one wins;
    /// none = git's combined default). Refused on other actions.
    #[serde(default)]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum RebaseAction {
    Pick,
    /// Pick with a new message.
    Reword,
    /// Meld into the previous commit, combining the messages.
    Squash,
    /// Meld into the previous commit, keeping only the previous message.
    Fixup,
    Drop,
}

/// A commit of a `RebasePlan`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlanCommit {
    pub sha: String,
    pub short: String,
    pub summary: String,
    pub author: String,
    /// Unix seconds (author time).
    pub time: i64,
    /// A merge commit of a `keep_merges` plan: replayed as planned, never
    /// listed in `RebaseInteractive.steps`.
    #[serde(default, skip_serializing_if = "is_false")]
    pub merge: bool,
}

/// One line of a `keep_merges` rebase plan (git's `--rebase-merges` todo).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PlanLine {
    pub kind: PlanLineKind,
    /// The todo line as git wrote it (picks are rewritten from `steps`;
    /// every other line is replayed exactly like this).
    pub line: String,
    /// Full id of the commit a `pick` or `merge` line names.
    #[serde(default)]
    pub sha: Option<String>,
    /// Linear segment: consecutive picks share one, and every non-pick line
    /// starts a new one. Commits can only be reordered within a segment.
    pub segment: u32,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PlanLineKind {
    /// An editable commit (the only kind `steps` can change).
    Pick,
    Label,
    Reset,
    /// Recreates a merge commit (`merge -C <sha> <label>`).
    Merge,
    /// `update-ref` (from `rebase.updateRefs`).
    UpdateRef,
    /// Anything else git put in the todo, replayed verbatim.
    Other,
}

fn is_false(b: &bool) -> bool {
    !*b
}

/// One entry of the undo (or redo) history.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UndoEntry {
    /// Echo it in `Undo`/`Redo`.
    pub id: u64,
    /// Short English description ("Commit", "Create branch feature"), for
    /// logs; the UI builds its own text from `kind` and `detail`.
    pub label: String,
    pub kind: UndoKind,
    /// Unix seconds when the operation was made.
    pub time: i64,
    /// Branch or tag name, commit summary, or target the operation was about.
    #[serde(default)]
    pub detail: Option<String>,
    /// Why undoing (or redoing) it right now would be refused, from a cheap
    /// check of refs and HEAD; None = it looks possible. A dirty work tree is
    /// only checked by the `Undo`/`Redo` request itself.
    #[serde(default)]
    pub blocked: Option<String>,
}

/// What an undo entry reverses.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum UndoKind {
    /// Undo moves the branch back, keeping the commit's changes staged.
    Commit,
    /// Undo restores the commit as it was before the amend (changes staged).
    Amend,
    /// Undo switches back (a local branch created for a remote one is deleted).
    Checkout,
    CreateBranch,
    DeleteBranch,
    RenameBranch,
    Reset,
    Merge,
    CherryPick,
    Revert,
    Rebase,
    InteractiveRebase,
    /// Undo stores the dropped stash again (as stash@{0}).
    StashDrop,
    CreateTag,
    DeleteTag,
    /// Undo switches back and deletes the new gitflow branch.
    FlowStart,
    /// Undo restores the flow branch (if deleted), moves main / develop back,
    /// deletes the tag and switches back to the flow branch.
    FlowFinish,
    /// The commits `git am` made (`ApplyPatch`). Undo moves the branch back.
    ApplyPatch,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum DiffTarget {
    /// Work tree vs index.
    Unstaged,
    /// Index vs HEAD.
    Staged,
    /// Commit vs its first parent (or empty tree for root commits).
    Commit { sha: String },
    /// Between two revisions; `to: None` = work tree.
    Range { from: String, to: Option<String> },
}

/// Row order of the commit graph. Every order lists a commit above all of
/// its parents; they differ in what comes next among the rest.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash, Default)]
#[serde(rename_all = "camelCase")]
pub enum GraphOrder {
    /// Branches kept together: a branch's line runs unbroken and a merged
    /// branch comes right under its merge (`git log --topo-order`).
    #[default]
    Topo,
    /// Newest committer date first (`git log --date-order`).
    CommitDate,
    /// Newest author date first (`git log --author-date-order`).
    AuthorDate,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum PullMode {
    /// Whatever the repo's git config says.
    #[default]
    Default,
    FastForwardOnly,
    Merge,
    Rebase,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum MergeMode {
    /// Fast-forward when possible, else a merge commit (unless git config says otherwise).
    #[default]
    Default,
    /// `--no-ff`: always a merge commit.
    NoFf,
    /// `--ff-only`: refused (GitFailed) when a merge commit would be needed.
    FfOnly,
    /// `--squash`: the changes staged, no commit.
    Squash,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum PatchMode {
    /// `git am --3way`: commits, keeping author and message. Needs mail-formatted patches.
    #[default]
    Am,
    /// `git apply`: work-tree changes only.
    Apply,
}

/// Largest patch `ApplyPatch` accepts and `FormatPatch` answers with.
pub const MAX_PATCH: usize = 20 * 1024 * 1024;

/// Whether `patch` is a mail-formatted patch (`git format-patch`), which `git am` needs: among
/// its first lines there is a `From <sha>` separator or a `From:` / `Subject:` header before any
/// diff. `git am` reading a bare diff from stdin would stop half way instead of refusing.
pub fn is_mail_patch(patch: &[u8]) -> bool {
    patch
        .split(|&b| b == b'\n')
        .take(40)
        .take_while(|l| !l.starts_with(b"diff ") && !l.starts_with(b"--- "))
        .any(|l| l.starts_with(b"From ") || l.starts_with(b"From: ") || l.starts_with(b"Subject: "))
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ResetMode {
    Soft,
    Mixed,
    Hard,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum OperationAction {
    Abort,
    Continue,
    Skip,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum BisectMarkKind {
    Good,
    Bad,
    Skip,
}

/// A bisect in progress, read from git's own files.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BisectState {
    /// The oldest commit known to have the bug.
    pub bad: Option<String>,
    pub good: Vec<String>,
    pub skipped: Vec<String>,
    /// HEAD: the commit being tested.
    pub current: Option<String>,
    /// Commits left to test after this one (git's own estimate).
    pub remaining: Option<u32>,
    /// About how many marks are left.
    pub steps: Option<u32>,
    /// The answer, once found.
    pub first_bad: Option<String>,
    /// Only skipped commits were left: the first bad one is among these.
    pub suspects: Vec<String>,
    /// Branch (or commit) `BisectReset` returns to.
    pub original: Option<String>,
    /// The commits the first bad one can still be (`bad` not reachable from any
    /// good one, `bad` included), when there are at most [`BISECT_CANDIDATES_MAX`].
    #[serde(default)]
    pub candidates: Option<Vec<String>>,
}

/// Longest `BisectState.candidates`; a wider range sends none.
pub const BISECT_CANDIDATES_MAX: u32 = 2000;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ConflictSide {
    Ours,
    Theirs,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub sha: String,
    pub short: String,
    pub summary: String,
    pub author: String,
    pub time: i64,
    /// Path at that commit (differs after renames).
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BlameLine {
    pub sha: String,
    pub author: String,
    pub time: i64,
    pub summary: String,
    pub line_no: u32,
    pub text: String,
}

// ───────────────────────── responses ─────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Response {
    Pong,
    Home {
        home: String,
        suggestions: Vec<String>,
    },
    Dir {
        path: String,
        entries: Vec<DirEntry>,
    },
    Repo {
        info: RepoInfo,
    },
    Refs {
        refs: Refs,
    },
    Log {
        total: u32,
        offset: u32,
        rows: Vec<GraphRow>,
        /// Present exactly when the request asked for `compact`: the colors of
        /// the lines arriving at the first row's centre, indexed by column
        /// (`null` = no line arrives in that column). See [`GraphRow`].
        #[serde(default, skip_serializing_if = "Option::is_none")]
        lane_colors: Option<Vec<Option<u16>>>,
    },
    Found {
        row: Option<u32>,
    },
    SearchHits {
        rows: Vec<u32>,
    },
    /// Answer to `SearchCode`, newest first. `truncated`: there may be more,
    /// because `limit` or (`timed_out`) the time budget was reached.
    SearchCodeHits {
        hits: Vec<CodeHit>,
        truncated: bool,
        timed_out: bool,
        /// Echo of `SearchCode.allRefs`; absent (false) from an older server.
        #[serde(default)]
        all_refs: bool,
    },
    CommitDetail {
        detail: CommitDetail,
    },
    Status {
        status: Status,
    },
    Diff {
        diff: FileDiff,
    },
    Compare {
        files: Vec<FileChange>,
        truncated: bool,
    },
    History {
        entries: Vec<HistoryEntry>,
    },
    Reflog {
        entries: Vec<ReflogEntry>,
    },
    Blame {
        lines: Vec<BlameLine>,
        truncated: bool,
    },
    Blob {
        /// Base64.
        data: String,
        /// Full size of what `data` holds (the real file when smudged).
        size: u64,
        truncated: bool,
        /// Present when the stored content is a Git LFS pointer.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        lfs: Option<LfsBlob>,
    },
    Template {
        text: Option<String>,
    },
    /// Answer to `FormatPatch`.
    Patch {
        /// Suggested file name (`0001-subject.patch`).
        name: String,
        /// The mbox, base64.
        data: String,
        /// Patches in it.
        commits: u32,
    },
    Repos {
        paths: Vec<String>,
    },
    /// Answer to `RebasePlan`.
    RebasePlan {
        /// `onto`, resolved to a commit id.
        onto_sha: String,
        head_sha: String,
        /// The branch being rebased (short name).
        branch: String,
        /// Oldest first, as a todo list.
        commits: Vec<PlanCommit>,
        /// `keep_merges` plans only: the whole todo, in order.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        lines: Vec<PlanLine>,
    },
    /// Answer to `UndoInfo`: the entries `Undo`/`Redo` would act on next.
    Undo {
        undo: Option<UndoEntry>,
        redo: Option<UndoEntry>,
    },
    /// Answer to `Worktrees`, in `git worktree list` order (main first).
    Worktrees {
        worktrees: Vec<Worktree>,
    },
    /// Answer to `LfsLocks`.
    LfsLocks {
        locks: Vec<LfsLockInfo>,
    },
    /// Answer to `FlowConfig`; None = gitflow is not set up.
    FlowConfig {
        config: Option<FlowConfig>,
    },
    /// Mutations answer with this; the frontend refreshes from events.
    Done {
        summary: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    pub name: String,
    pub is_dir: bool,
    /// Directory containing `.git`.
    pub is_repo: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RepoInfo {
    /// Work tree root.
    pub root: String,
    pub name: String,
    /// Branch name, or None when detached.
    pub head_branch: Option<String>,
    pub head_sha: Option<String>,
    pub commit_count: u32,
    /// Tracked files in the index.
    pub file_count: u32,
    /// "inotify" or "poll".
    pub watch_mode: String,
    /// Bare repository: no work tree, so no staging or commits from the UI.
    #[serde(default)]
    pub bare: bool,
    /// Top-level submodules (same list as `Refs.submodules`).
    #[serde(default)]
    pub submodules: Vec<Submodule>,
    /// Git LFS, when the repository uses it (`filter=lfs` in an attributes
    /// file, or an LFS object store); None otherwise.
    #[serde(default)]
    pub lfs: Option<LfsInfo>,
    /// Active graph row order (`SetGraphOrder`); older servers omit it (topo).
    #[serde(default)]
    pub order: GraphOrder,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Refs {
    pub head: Option<String>,
    pub local: Vec<Branch>,
    pub remotes: Vec<Remote>,
    pub tags: Vec<Tag>,
    pub stashes: Vec<Stash>,
    /// Top-level submodules (gitlinks in the index), by path. Nested ones:
    /// open the submodule (`OpenRepo` on its path) and ask there.
    #[serde(default)]
    pub submodules: Vec<Submodule>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Submodule {
    /// Relative to the work tree root.
    pub path: String,
    /// Name in `.gitmodules` (usually the path).
    pub name: String,
    /// The local config's URL once initialized, else `.gitmodules`'.
    pub url: Option<String>,
    /// Commit the superproject records (the index's gitlink).
    pub recorded_sha: Option<String>,
    /// Commit checked out in the submodule; None when not initialized.
    pub head_sha: Option<String>,
    pub status: SubmoduleStatus,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SubmoduleStatus {
    /// Not checked out (`git submodule update --init` fixes it).
    Uninitialized,
    Clean,
    /// Checked-out commit matches, but its work tree has changes
    /// (tracked or untracked).
    Modified,
    /// A different commit is checked out than the superproject records
    /// (takes precedence over `modified`).
    OutOfDate,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Worktree {
    /// Absolute path, as git reports it.
    pub path: String,
    /// Short branch name; None when detached (or bare).
    pub branch: Option<String>,
    /// Checked-out commit; None for a bare entry or an unborn branch.
    pub head: Option<String>,
    #[serde(default)]
    pub detached: bool,
    /// The main entry of a bare repository.
    #[serde(default)]
    pub bare: bool,
    pub locked: bool,
    #[serde(default)]
    pub lock_reason: Option<String>,
    /// Its directory is gone; `WorktreePrune` would forget it.
    pub prunable: bool,
    /// The main worktree (first in git's list).
    pub is_main: bool,
    /// The one open right now.
    pub is_current: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LfsInfo {
    /// `git lfs` runs on the server.
    pub installed: bool,
    /// Patterns with `filter=lfs`, from `.gitattributes` files (nested ones
    /// prefixed with their directory) and `info/attributes`.
    pub tracked_patterns: Vec<String>,
}

/// The LFS pointer behind a `Blob` answer.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LfsBlob {
    /// sha256 of the real content.
    pub oid: String,
    /// Size of the real content.
    pub size: u64,
    /// `data` is the real content (else it is the pointer text).
    pub smudged: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LfsLockInfo {
    pub id: String,
    pub path: String,
    pub owner: Option<String>,
    /// RFC 3339, as the LFS server reports it.
    pub locked_at: Option<String>,
    /// Held by the current user (None when the server could not say).
    pub ours: Option<bool>,
}

/// A commit's signature, from `git log --format=%G?`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SignatureInfo {
    pub status: SignatureStatus,
    /// `%GS`: who signed, per the key.
    #[serde(default)]
    pub signer: Option<String>,
    /// `%GK`: the key id / fingerprint.
    #[serde(default)]
    pub key: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SignatureStatus {
    /// `G`: good and trusted.
    Good,
    /// `U`: good, but the key is not trusted.
    Untrusted,
    /// `B`: the signature does not match.
    Bad,
    /// `E`: cannot be checked (key not available, no gpg, no allowed
    /// signers file for ssh signatures).
    UnknownKey,
    /// `X` / `Y`: the signature or the key has expired.
    Expired,
    /// `R`: made by a revoked key.
    Revoked,
    /// Not signed.
    None,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Branch {
    /// Short name, e.g. "main" or "origin/main".
    pub name: String,
    pub sha: String,
    pub is_head: bool,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    /// Graph lane color index of its tip (same palette as GraphRow.color).
    pub color: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Remote {
    pub name: String,
    pub url: Option<String>,
    pub branches: Vec<Branch>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Tag {
    pub name: String,
    pub sha: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Stash {
    pub index: u32,
    pub message: String,
    pub sha: String,
}

/// One commit row of the graph.
///
/// Lanes are columns, 0 = leftmost. Drawing rule: the commit dot sits at
/// (`lane`, row centre). `down` lists every line segment between this row's
/// centre and the next row's centre: a curve/line from column `from` at this
/// row to column `to` at the next row. That covers the commit's own edges to
/// its parents and every lane just passing through. The last loaded row's
/// `down` still describes lines that continue into rows not loaded yet.
/// `down` is sorted by (`to`, `from`) and has at most one segment per
/// (`from`, `to`) pair.
///
/// # Compact encoding (`Log { compact: true }`)
///
/// Most of a deep page is lanes running straight down or shifting left
/// together, so a compact answer leaves out of `down` the segments a reader
/// can infer, adds `bends` to rows (left out when empty) and `laneColors` to
/// the `Log` answer. Rows are otherwise unchanged. When `laneColors` is
/// absent, rows are full (a server may always answer that way, e.g. an old
/// one). Decode page by page, top to bottom, keeping one color per column,
/// `arriving`:
///
/// - `arriving[c]` is the color of the line arriving at column `c` at the
///   current row's centre, or none. For the page's first row it is
///   `laneColors` (columns past its end: none).
/// - `bends` is a flat list of runs `[from, to, count, from, to, count, …]`;
///   each run stands for the segments `{from: from + i, to: to + i, color:
///   arriving[from + i]}` for `i` in `0..count`.
/// - A row's full `down` is its compact `down`, plus the segments of its
///   `bends`, plus one straight segment `{from: c, to: c, color: arriving[c]}`
///   for every column `c` where a line arrives, except the row's own `lane`
///   and every column that is the `from` of a segment in the compact `down`
///   or in `bends`. Sort the result by (`to`, `from`).
/// - Then `arriving` for the next row is rebuilt from scratch out of this
///   row's full `down`: for every segment with `from != to`, then for every
///   segment with `from == to` (so a straight one wins a shared column),
///   `arriving[to] = color`. Columns no segment reaches are none.
///
/// The server leaves a segment out of `down` only when these rules rebuild
/// it exactly, and keeps everything else. Reference code: [`compact_downs`]
/// and [`expand_compact_downs`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GraphRow {
    pub sha: String,
    pub short: String,
    pub parents: Vec<String>,
    pub summary: String,
    pub author: String,
    pub email: String,
    /// Unix seconds (author time).
    pub time: i64,
    pub lane: u16,
    /// Palette index; stable per branch line, not per column.
    pub color: u16,
    pub down: Vec<Segment>,
    /// Ref labels pointing here, for drawing chips.
    pub refs: Vec<RefLabel>,
    /// Compact encoding only: runs of segments `[from, to, count, …]` whose
    /// colors are those of the lines arriving at their `from` columns.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub bends: Vec<u16>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Segment {
    pub from: u16,
    pub to: u16,
    pub color: u16,
}

/// One row's `down` and `bends` in the compact encoding (see [`GraphRow`]).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CompactDown {
    pub down: Vec<Segment>,
    pub bends: Vec<u16>,
}

/// `arriving` for the row after one whose full `down` this is (see
/// [`GraphRow`], compact encoding). Trailing empty columns are left out.
pub fn arriving_colors(down: &[Segment]) -> Vec<Option<u16>> {
    let width = down.iter().map(|s| s.to as usize + 1).max().unwrap_or(0);
    let mut out = vec![None; width];
    for straight in [false, true] {
        for s in down.iter().filter(|s| (s.from == s.to) == straight) {
            out[s.to as usize] = Some(s.color);
        }
    }
    out
}

/// Compact form of consecutive rows. `lane_colors` is `arriving` at the
/// first row (what the `Log` answer sends as `laneColors`); `lanes[i]` and
/// `downs[i]` are row `i`'s dot column and full `down`.
///
/// `None` when the rows cannot be encoded: a line arrives in a column other
/// than the dot's and no segment leaves that column. A laid-out graph never
/// does that (lines end only at dots); the caller then sends full rows.
pub fn compact_downs(
    lane_colors: &[Option<u16>],
    lanes: &[u16],
    downs: &[Vec<Segment>],
) -> Option<Vec<CompactDown>> {
    let mut arriving = lane_colors.to_vec();
    let mut froms: Vec<u16> = Vec::new();
    let mut bent: Vec<Segment> = Vec::new();
    let mut out = Vec::with_capacity(downs.len());
    for (&lane, down) in lanes.iter().zip(downs) {
        let width = down
            .iter()
            .map(|s| s.from as usize + 1)
            .max()
            .unwrap_or(0)
            .max(arriving.len());
        froms.clear();
        froms.resize(width, 0);
        for s in down {
            froms[s.from as usize] += 1;
        }
        let arrives = |c: u16| arriving.get(c as usize).copied().flatten();
        if (0..arriving.len() as u16)
            .any(|c| c != lane && arrives(c).is_some() && froms[c as usize] == 0)
        {
            return None;
        }
        let mut row = CompactDown::default();
        bent.clear();
        for s in down {
            if s.from == lane || arrives(s.from) != Some(s.color) {
                row.down.push(*s);
            } else if s.from != s.to || froms[s.from as usize] > 1 {
                bent.push(*s);
            } // else: a straight line, inferred
        }
        bent.sort_unstable_by_key(|s| (s.from, s.to));
        for s in &bent {
            match row.bends.len() {
                n if n >= 3
                    && row.bends[n - 3] + row.bends[n - 1] == s.from
                    && row.bends[n - 2] + row.bends[n - 1] == s.to =>
                {
                    row.bends[n - 1] += 1
                }
                _ => row.bends.extend([s.from, s.to, 1]),
            }
        }
        out.push(row);
        arriving = arriving_colors(down);
    }
    Some(out)
}

/// Full `down` of every row from the compact form (the decoding rule in
/// [`GraphRow`]); the inverse of [`compact_downs`]. `rows[i]` is row `i`'s
/// `lane`, compact `down` and `bends`.
pub fn expand_compact_downs(
    lane_colors: &[Option<u16>],
    rows: &[(u16, &[Segment], &[u16])],
) -> Vec<Vec<Segment>> {
    let mut arriving = lane_colors.to_vec();
    let mut out = Vec::with_capacity(rows.len());
    for &(lane, compact, bends) in rows {
        let mut down = compact.to_vec();
        let mut taken: Vec<u16> = compact.iter().map(|s| s.from).collect();
        for &[from, to, count] in bends.as_chunks::<3>().0 {
            for i in 0..count {
                let color = arriving.get((from + i) as usize).copied().flatten();
                down.push(Segment {
                    from: from + i,
                    to: to + i,
                    color: color.unwrap_or(0),
                });
                taken.push(from + i);
            }
        }
        for (c, color) in arriving.iter().enumerate() {
            let (c, Some(color)) = (c as u16, *color) else {
                continue;
            };
            if c != lane && !taken.contains(&c) {
                down.push(Segment {
                    from: c,
                    to: c,
                    color,
                });
            }
        }
        down.sort_unstable_by_key(|s| (s.to, s.from));
        arriving = arriving_colors(&down);
        out.push(down);
    }
    out
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RefLabel {
    pub name: String,
    pub kind: RefKind,
    pub color: u16,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum RefKind {
    /// Local branch currently checked out.
    Head,
    Local,
    Remote,
    Tag,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CommitDetail {
    pub sha: String,
    pub parents: Vec<String>,
    pub author: String,
    pub email: String,
    pub time: i64,
    pub committer: String,
    pub commit_time: i64,
    /// Full message, summary line included.
    pub message: String,
    pub files: Vec<FileChange>,
    /// True when `files` was cut short (commits touching a huge number of files).
    #[serde(default)]
    pub files_truncated: bool,
    /// Status `none` for an unsigned commit; None only when it could not be
    /// checked.
    #[serde(default)]
    pub signature: Option<SignatureInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    pub path: String,
    /// Set for renames/copies.
    pub old_path: Option<String>,
    pub kind: ChangeKind,
    /// None for binary files.
    pub added: Option<u32>,
    pub removed: Option<u32>,
    /// Stored as a Git LFS pointer (`filter=lfs` per the work tree's
    /// attributes). Left out when false.
    #[serde(default, skip_serializing_if = "is_false")]
    pub lfs: bool,
    /// Set (in `Status`) when the path is a submodule: its state. Left out
    /// for ordinary files.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub submodule: Option<SubmoduleStatus>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ChangeKind {
    Added,
    Modified,
    Deleted,
    Renamed,
    Copied,
    TypeChanged,
    Untracked,
    Conflicted,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub staged: Vec<FileChange>,
    /// Includes untracked and conflicted files.
    pub unstaged: Vec<FileChange>,
    /// "merge", "rebase", "cherry-pick" … when one is in progress.
    pub operation: Option<String>,
    /// A `merge --squash` waits to be committed (`.git/SQUASH_MSG`, no operation in
    /// progress). `Operation` abort then undoes it (`git reset --merge`).
    #[serde(default, skip_serializing_if = "is_false")]
    pub squash: bool,
    /// Set while bisecting (also alongside another `operation`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bisect: Option<Box<BisectState>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    pub path: String,
    pub old_path: Option<String>,
    pub binary: bool,
    /// True when cut short because the diff was huge.
    pub truncated: bool,
    pub hunks: Vec<Hunk>,
    /// A Git LFS file: the hunks compare pointer texts; fetch both sides
    /// with `Blob` for the real contents. Left out when false.
    #[serde(default, skip_serializing_if = "is_false")]
    pub lfs: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Hunk {
    /// Short hash of the hunk's header and lines; echo it back in
    /// StageHunk/StageLines/DiscardHunk so a stale click can't hit the wrong hunk.
    #[serde(default)]
    pub id: String,
    /// False when the hunk was cut by truncation: it must not be staged.
    #[serde(default = "yes")]
    pub complete: bool,
    /// The "@@ -a,b +c,d @@ context" line.
    pub header: String,
    pub old_start: u32,
    pub old_lines: u32,
    pub new_start: u32,
    pub new_lines: u32,
    pub lines: Vec<DiffLine>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiffLine {
    pub kind: LineKind,
    pub old_no: Option<u32>,
    pub new_no: Option<u32>,
    /// Without the leading +/-/space and without the newline.
    pub text: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum LineKind {
    Context,
    Add,
    Remove,
    /// "\ No newline at end of file"
    NoNewline,
}

fn yes() -> bool {
    true
}

// ───────────────────────── events ─────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum Event {
    /// Work-tree files changed (debounced ~150 ms). `paths` is a sample,
    /// relative to the repo root, at most 20 entries.
    WorkTreeChanged { paths: Vec<String> },
    /// The index changed (stage/unstage, also by a terminal on the server).
    IndexChanged,
    /// Branches, tags, HEAD or stashes moved. The server has already rebuilt
    /// the graph when this arrives; `total` is the new row count.
    RefsChanged { total: u32 },
    /// The watcher had to fall back to polling (e.g. inotify limit).
    WatchDegraded { reason: String },
}

// ───────────────────────── framing ─────────────────────────

#[derive(Debug, thiserror::Error)]
pub enum FrameError {
    #[error("io: {0}")]
    Io(#[from] io::Error),
    #[error("frame too large: {0} bytes")]
    TooLarge(usize),
    #[error("bad json: {0}")]
    Json(#[from] serde_json::Error),
}

/// Source namespaces an explicit fetch refspec may read.
pub const FETCH_SRC_PREFIXES: &[&str] = &[
    "refs/pull/",
    "refs/merge-requests/",
    "refs/heads/",
    "refs/remotes/",
    "refs/tags/",
];

/// Local namespaces an explicit fetch refspec may write.
pub const FETCH_DST_PREFIXES: &[&str] = &["refs/remotes/", "refs/heads/", "refs/ratatosk/"];

/// Checks one explicit fetch refspec: `[+]<src>:<dst>`, full ref names only
/// (no globs, no negative or deleting refspecs), `src` under
/// [`FETCH_SRC_PREFIXES`], `dst` under [`FETCH_DST_PREFIXES`], each a valid
/// ref name by `git check-ref-format` rules. Returns why it is refused.
pub fn check_fetch_refspec(spec: &str) -> Result<(), String> {
    let refuse = |why: &str| Err(format!("invalid refspec {spec:?}: {why}"));
    if spec.len() > 1024 {
        return refuse("too long");
    }
    if spec.starts_with('-') {
        return refuse("starts with '-'");
    }
    let body = spec.strip_prefix('+').unwrap_or(spec);
    let Some((src, dst)) = body.split_once(':') else {
        return refuse("needs <src>:<dst>");
    };
    if !FETCH_SRC_PREFIXES.iter().any(|p| src.starts_with(p)) {
        return refuse("source is outside the allowed namespaces");
    }
    if !FETCH_DST_PREFIXES.iter().any(|p| dst.starts_with(p)) {
        return refuse("destination is outside the allowed namespaces");
    }
    for name in [src, dst] {
        if let Err(why) = check_ref_name(name) {
            return refuse(why);
        }
    }
    Ok(())
}

/// `git check-ref-format` rules for a full ref name (no `--allow-onelevel`,
/// no globs).
fn check_ref_name(name: &str) -> Result<(), &'static str> {
    if name.ends_with('/') || name.ends_with('.') || name.contains("//") {
        return Err("bad ref name");
    }
    if name.contains("..") || name.contains("@{") {
        return Err("bad ref name");
    }
    if name
        .chars()
        .any(|c| c.is_control() || c.is_whitespace() || "~^:?*[\\\u{7f}".contains(c))
    {
        return Err("bad character in ref name");
    }
    for comp in name.split('/') {
        if comp.is_empty() || comp.starts_with('.') || comp.ends_with(".lock") {
            return Err("bad ref name component");
        }
    }
    Ok(())
}

/// Writes one frame and flushes.
pub fn write_frame<W: Write, T: Serialize>(w: &mut W, msg: &T) -> Result<(), FrameError> {
    // Length and body go out in one write: two small writes stall on
    // Nagle + delayed ACK over ssh (~40 ms per frame).
    let mut buf = vec![0u8; 4];
    serde_json::to_writer(&mut buf, msg)?;
    let len = buf.len() - 4;
    if len > MAX_FRAME {
        return Err(FrameError::TooLarge(len));
    }
    buf[..4].copy_from_slice(&(len as u32).to_le_bytes());
    w.write_all(&buf)?;
    w.flush()?;
    Ok(())
}

/// Reads one frame. `Ok(None)` on clean EOF before a new frame starts.
pub fn read_frame<R: Read, T: for<'de> Deserialize<'de>>(
    r: &mut R,
) -> Result<Option<T>, FrameError> {
    match read_frame_raw(r)? {
        Some(buf) => Ok(Some(serde_json::from_slice(&buf)?)),
        None => Ok(None),
    }
}

/// Reads one frame's body without decoding it, so a reader can try a typed
/// decode first and fall back to a generic one without parsing twice on the
/// common path. `Ok(None)` on clean EOF before a new frame starts.
pub fn read_frame_raw<R: Read>(r: &mut R) -> Result<Option<Vec<u8>>, FrameError> {
    // A clean EOF is only one that lands exactly between frames; EOF partway
    // through the length prefix means the peer died mid-frame.
    let mut len = [0u8; 4];
    let mut got = 0;
    while got < 4 {
        match r.read(&mut len[got..]) {
            Ok(0) if got == 0 => return Ok(None),
            Ok(0) => return Err(io::Error::from(io::ErrorKind::UnexpectedEof).into()),
            Ok(n) => got += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e.into()),
        }
    }
    let n = u32::from_le_bytes(len) as usize;
    if n > MAX_FRAME {
        return Err(FrameError::TooLarge(n));
    }
    let mut buf = vec![0u8; n];
    r.read_exact(&mut buf)?;
    Ok(Some(buf))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_request() {
        let msg = ClientMsg::Request {
            id: 7,
            req: Request::Log {
                offset: 0,
                limit: 200,
                compact: true,
            },
        };
        let mut buf = Vec::new();
        write_frame(&mut buf, &msg).unwrap();
        let back: ClientMsg = read_frame(&mut buf.as_slice()).unwrap().unwrap();
        assert_eq!(back, msg);
    }

    #[test]
    fn json_shape_is_tagged_camel_case() {
        let msg = ClientMsg::Request {
            id: 1,
            req: Request::CreateBranch {
                name: "x".into(),
                start: None,
                checkout: true,
            },
        };
        let v: serde_json::Value = serde_json::to_value(&msg).unwrap();
        assert_eq!(v["type"], "request");
        assert_eq!(v["req"]["type"], "createBranch");
        assert_eq!(v["req"]["checkout"], true);
        let r = ServerMsg::Response {
            id: 1,
            result: RpcResult::Ok {
                value: Response::Pong,
            },
        };
        let v: serde_json::Value = serde_json::to_value(&r).unwrap();
        assert_eq!(v["result"]["type"], "ok");
        assert_eq!(v["result"]["value"]["type"], "pong");
    }

    #[test]
    fn rebase_and_undo_shapes() {
        let v: serde_json::Value = serde_json::to_value(Request::RebaseInteractive {
            onto: "main".into(),
            steps: vec![RebaseStep {
                sha: "abc".into(),
                action: RebaseAction::Reword,
                message: Some("m".into()),
            }],
            keep_merges: false,
        })
        .unwrap();
        assert_eq!(v["type"], "rebaseInteractive");
        assert_eq!(v["steps"][0]["action"], "reword");
        // message may be left out
        let s: RebaseStep = serde_json::from_str(r#"{"sha":"a","action":"fixup"}"#).unwrap();
        assert_eq!(s.message, None);
        let v = serde_json::to_value(Request::Undo { id: 3 }).unwrap();
        assert_eq!(v, serde_json::json!({"type": "undo", "id": 3}));
        let v = serde_json::to_value(Response::Undo {
            undo: Some(UndoEntry {
                id: 1,
                label: "Commit".into(),
                kind: UndoKind::StashDrop,
                time: 5,
                detail: None,
                blocked: None,
            }),
            redo: None,
        })
        .unwrap();
        assert_eq!(v["type"], "undo");
        assert_eq!(v["undo"]["kind"], "stashDrop");
        assert!(v["redo"].is_null());
        let v = serde_json::to_value(Response::RebasePlan {
            onto_sha: "o".into(),
            head_sha: "h".into(),
            branch: "b".into(),
            commits: vec![],
            lines: vec![],
        })
        .unwrap();
        assert_eq!(v["ontoSha"], "o");
        assert!(v.get("lines").is_none());
    }

    #[test]
    fn additions_are_optional_on_the_wire() {
        // requests from older clients still parse, with the new fields off
        let r: Request =
            serde_json::from_str(r#"{"type":"commit","message":"m","amend":false}"#).unwrap();
        assert!(matches!(r, Request::Commit { sign: None, .. }));
        let r: Request =
            serde_json::from_str(r#"{"type":"blob","rev":":2","path":"a","maxBytes":9}"#).unwrap();
        assert!(matches!(r, Request::Blob { raw: false, .. }));
        let r: Request = serde_json::from_str(r#"{"type":"rebasePlan","onto":"main"}"#).unwrap();
        assert!(matches!(
            r,
            Request::RebasePlan {
                keep_merges: false,
                ..
            }
        ));
        let r: Request = serde_json::from_str(r#"{"type":"submoduleSync"}"#).unwrap();
        assert_eq!(
            r,
            Request::SubmoduleSync {
                paths: vec![],
                recursive: false
            }
        );
        let r: Request = serde_json::from_str(
            r#"{"type":"flowInit","main":"main","develop":"dev","prefixes":{"feature":"f/"}}"#,
        )
        .unwrap();
        match r {
            Request::FlowInit { prefixes, .. } => {
                assert_eq!(prefixes.feature, "f/");
                assert_eq!(prefixes.release, "release/");
                assert_eq!(prefixes.version_tag, "");
            }
            other => panic!("{other:?}"),
        }
        let v = serde_json::to_value(Request::WriteFile {
            path: "a".into(),
            content_base64: "eA==".into(),
            stage: true,
        })
        .unwrap();
        assert_eq!(v["contentBase64"], "eA==");
        let v = serde_json::to_value(Request::FlowFinish {
            kind: FlowKind::Hotfix,
            name: "1.0.1".into(),
            tag_message: None,
            delete_branch: true,
        })
        .unwrap();
        assert_eq!(v["kind"], "hotfix");
        assert_eq!(v["deleteBranch"], true);
        // old answers still parse; empty additions stay off the wire
        let fc: FileChange = serde_json::from_str(
            r#"{"path":"a","oldPath":null,"kind":"modified","added":1,"removed":0}"#,
        )
        .unwrap();
        assert!(!fc.lfs && fc.submodule.is_none());
        let v = serde_json::to_value(&fc).unwrap();
        assert!(v.get("lfs").is_none() && v.get("submodule").is_none());
        let fc = FileChange {
            submodule: Some(SubmoduleStatus::OutOfDate),
            lfs: true,
            ..fc
        };
        let v = serde_json::to_value(&fc).unwrap();
        assert_eq!(v["submodule"], "outOfDate");
        assert_eq!(v["lfs"], true);
        let info: RepoInfo = serde_json::from_str(
            r#"{"root":"/r","name":"r","headBranch":null,"headSha":null,"commitCount":0,
                "fileCount":0,"watchMode":"poll"}"#,
        )
        .unwrap();
        assert!(info.submodules.is_empty() && info.lfs.is_none());
        assert_eq!(info.order, GraphOrder::Topo, "older servers mean topo");
        let v = serde_json::to_value(RepoInfo {
            order: GraphOrder::AuthorDate,
            ..info
        })
        .unwrap();
        assert_eq!(v["order"], "authorDate");
        let v = serde_json::to_value(Request::SetGraphOrder {
            order: GraphOrder::CommitDate,
        })
        .unwrap();
        assert_eq!(
            v,
            serde_json::json!({"type": "setGraphOrder", "order": "commitDate"})
        );
        let q: Request =
            serde_json::from_str(r#"{"type":"setGraphOrder","order":"topo"}"#).unwrap();
        assert_eq!(
            q,
            Request::SetGraphOrder {
                order: GraphOrder::Topo
            }
        );
        let v = serde_json::to_value(SignatureInfo {
            status: SignatureStatus::UnknownKey,
            signer: None,
            key: Some("K".into()),
        })
        .unwrap();
        assert_eq!(v["status"], "unknownKey");
        let v = serde_json::to_value(PlanLine {
            kind: PlanLineKind::UpdateRef,
            line: "update-ref refs/heads/x".into(),
            sha: None,
            segment: 2,
        })
        .unwrap();
        assert_eq!(v["kind"], "updateRef");
        let v = serde_json::to_value(Response::Blob {
            data: String::new(),
            size: 0,
            truncated: false,
            lfs: None,
        })
        .unwrap();
        assert!(v.get("lfs").is_none());
        assert_eq!(
            serde_json::to_value(UndoKind::FlowFinish).unwrap(),
            "flowFinish"
        );
    }

    #[test]
    fn log_compact_is_optional_on_the_wire() {
        // old clients leave `compact` out and get the full answer shape
        let r: Request = serde_json::from_str(r#"{"type":"log","offset":5,"limit":9}"#).unwrap();
        assert_eq!(
            r,
            Request::Log {
                offset: 5,
                limit: 9,
                compact: false
            }
        );
        let full = Response::Log {
            total: 0,
            offset: 0,
            rows: vec![],
            lane_colors: None,
        };
        let v = serde_json::to_value(&full).unwrap();
        assert!(v.get("laneColors").is_none());
        let compact = Response::Log {
            total: 0,
            offset: 0,
            rows: vec![],
            lane_colors: Some(vec![Some(2), None]),
        };
        let v = serde_json::to_value(&compact).unwrap();
        assert_eq!(v["laneColors"], serde_json::json!([2, null]));
        // rows of full answers look exactly as before
        let row: GraphRow = serde_json::from_str(
            r#"{"sha":"a","short":"a","parents":[],"summary":"","author":"","email":"",
                "time":0,"lane":0,"color":0,"down":[],"refs":[]}"#,
        )
        .unwrap();
        assert!(row.bends.is_empty());
        assert!(serde_json::to_value(&row).unwrap().get("bends").is_none());
    }

    fn seg(from: u16, to: u16, color: u16) -> Segment {
        Segment { from, to, color }
    }

    #[test]
    fn compact_downs_round_trip_by_hand() {
        let lane_colors = vec![Some(1), Some(5), None, Some(3), Some(4), Some(2)];
        let downs = vec![
            // dot in lane 1; lane 0 passes straight (inferred); lanes 3..=5
            // shift left by one (one run)
            vec![
                seg(0, 0, 1),
                seg(1, 1, 5),
                seg(3, 2, 3),
                seg(4, 3, 4),
                seg(5, 4, 2),
            ],
            // lane 0 straight but recolored, so it stays explicit; a merge
            // edge leaves the dot; lane 3 forks (two runs of one)
            vec![
                seg(0, 0, 6),
                seg(1, 1, 5),
                seg(2, 2, 3),
                seg(3, 3, 4),
                seg(4, 4, 2),
                seg(1, 5, 7),
                seg(3, 6, 4),
            ],
            // a root commit in lane 2; lanes 3..=6 shift into it
            vec![
                seg(0, 0, 6),
                seg(1, 1, 5),
                seg(3, 2, 4),
                seg(4, 3, 2),
                seg(5, 4, 7),
                seg(6, 5, 4),
            ],
        ];
        let lanes = vec![1, 1, 2];
        let compact = compact_downs(&lane_colors, &lanes, &downs).unwrap();
        let row = |down: Vec<Segment>, bends: Vec<u16>| CompactDown { down, bends };
        assert_eq!(
            compact,
            vec![
                row(vec![seg(1, 1, 5)], vec![3, 2, 3]),
                row(
                    vec![seg(0, 0, 6), seg(1, 1, 5), seg(1, 5, 7)],
                    vec![3, 3, 1, 3, 6, 1]
                ),
                row(vec![], vec![3, 2, 4]),
            ]
        );
        let rows: Vec<(u16, &[Segment], &[u16])> = lanes
            .iter()
            .zip(&compact)
            .map(|(&l, c)| (l, c.down.as_slice(), c.bends.as_slice()))
            .collect();
        assert_eq!(expand_compact_downs(&lane_colors, &rows), downs);
        // a line stopping outside the dot cannot be encoded
        assert_eq!(
            compact_downs(&[Some(1), Some(2)], &[0], &[vec![seg(0, 0, 1)]]),
            None
        );
    }

    #[test]
    fn eof_is_none() {
        let empty: &[u8] = &[];
        let got: Option<ClientMsg> = read_frame(&mut &*empty).unwrap();
        assert!(got.is_none());
    }

    #[test]
    fn fetch_refspecs_default_and_roundtrip() {
        let old: Request =
            serde_json::from_str(r#"{"type":"fetch","remote":"origin","prune":false}"#).unwrap();
        match old {
            Request::Fetch {
                refspecs,
                background,
                ..
            } => assert!(refspecs.is_empty() && !background),
            _ => panic!("not a fetch"),
        }
        let r = Request::Fetch {
            remote: Some("origin".into()),
            prune: false,
            refspecs: vec!["+refs/pull/7/head:refs/remotes/origin/pr/7".into()],
            background: false,
        };
        let s = serde_json::to_string(&r).unwrap();
        assert!(s.contains(r#""refspecs":["+refs/pull/7/head:refs/remotes/origin/pr/7"]"#));
        let back: Request = serde_json::from_str(&s).unwrap();
        assert_eq!(serde_json::to_string(&back).unwrap(), s);
        assert!(!s.contains("background"));
        let quiet = r#"{"type":"fetch","remote":null,"background":true}"#;
        assert!(matches!(
            serde_json::from_str(quiet).unwrap(),
            Request::Fetch {
                background: true,
                ..
            }
        ));
    }

    #[test]
    fn fetch_refspec_validation() {
        for ok in [
            "+refs/pull/7/head:refs/remotes/origin/pr/7",
            "refs/pull/7/head:refs/remotes/origin/pr/7",
            "+refs/merge-requests/12/head:refs/remotes/up/pr/12",
            "refs/heads/main:refs/remotes/fork/main",
            "refs/heads/feature/x:refs/heads/feature/x",
            "refs/tags/v1.0:refs/ratatosk/tags/v1.0",
            "refs/remotes/a/b:refs/ratatosk/x",
        ] {
            assert_eq!(check_fetch_refspec(ok), Ok(()), "{ok}");
        }
        for bad in [
            "",
            "-refs/pull/7/head:refs/remotes/o/pr/7",
            "--upload-pack=x",
            "+-refs/pull/7/head:refs/remotes/o/pr/7",
            "refs/pull/7/head",
            "refs/pull/7/head:",
            ":refs/remotes/o/x",
            "^refs/heads/x",
            "refs/pull/*/head:refs/remotes/o/pr/*",
            "refs/notes/x:refs/remotes/o/x",
            "HEAD:refs/remotes/o/x",
            "main:refs/remotes/o/main",
            "refs/heads/x:refs/tags/x",
            "refs/heads/x:refs/notes/x",
            "refs/heads/x:HEAD",
            "refs/heads/x:refs/remotes/o/a:b",
            "refs/heads/a..b:refs/remotes/o/x",
            "refs/heads/x:refs/remotes/o/../../heads/main",
            "refs/heads/x:refs/remotes/o/x.lock",
            "refs/heads/x:refs/remotes/o/.x",
            "refs/heads/x:refs/remotes/o/x/",
            "refs/heads/x:refs/remotes/o//x",
            "refs/heads/x y:refs/remotes/o/x",
            "refs/heads/x\n:refs/remotes/o/x",
            "refs/heads/x@{1}:refs/remotes/o/x",
            "refs/heads/x\\y:refs/remotes/o/x",
            "refs/heads/x:refs/remotes/o/x.",
        ] {
            assert!(check_fetch_refspec(bad).is_err(), "{bad:?} passed");
        }
        assert!(
            check_fetch_refspec(&format!("refs/heads/{}:refs/heads/x", "a".repeat(1100))).is_err()
        );
    }
}

// ───────────────────────── code search ─────────────────────────

/// One commit found by `SearchCode`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CodeHit {
    pub sha: String,
    pub summary: String,
    pub author: String,
    /// Unix seconds (author time).
    pub time: i64,
}

/// How long `SearchCode` may run before it answers with what it has.
pub const CODE_SEARCH_BUDGET: std::time::Duration = std::time::Duration::from_secs(30);
/// Largest `SearchCode.limit`; bigger ones are lowered to it.
pub const CODE_SEARCH_MAX: u32 = 500;
/// The `git log -z` format [`parse_code_hits`] reads.
pub const CODE_SEARCH_FORMAT: &str = "--format=%H%x00%an%x00%at%x00%s";

/// Rejects a `SearchCode.query` git could not take as one argument.
pub fn check_code_query(query: &str) -> Result<(), &'static str> {
    if query.is_empty() {
        Err("empty search text")
    } else if query.len() > 4096 || query.contains('\0') {
        Err("search text is too long or has a NUL byte")
    } else {
        Ok(())
    }
}

/// The records of `git log -z` with [`CODE_SEARCH_FORMAT`]. A record cut off
/// by a stopped git (no closing NUL) is dropped.
pub fn parse_code_hits(out: &[u8]) -> Vec<CodeHit> {
    let mut fields: Vec<&[u8]> = out.split(|&b| b == 0).collect();
    // what follows the last NUL: nothing, or a half-written field
    fields.pop();
    let text = |b: &[u8]| String::from_utf8_lossy(b).into_owned();
    // four fields a commit; a half record at the end is left over
    let (records, _) = fields.as_chunks::<4>();
    records
        .iter()
        .map(|f| CodeHit {
            sha: text(f[0]),
            author: text(f[1]),
            time: text(f[2]).parse().unwrap_or(0),
            summary: text(f[3]),
        })
        .collect()
}
