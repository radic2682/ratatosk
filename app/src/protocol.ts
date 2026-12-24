// Mirror of crates/protocol/src/lib.rs. Keep in sync.
// JSON shape: enums internally tagged by "type", fields camelCase.
// Rust Option<T> serializes as `null` (no skip_serializing_if), so optional
// fields are typed `T | null`.

export const PROTOCOL_VERSION = 1;

/** The connection target for repositories on the computer the app runs on (never an ssh host). */
export const LOCAL_TARGET = ":local";

// ───────────── envelopes ─────────────

export type ClientMsg =
  | { type: "request"; id: number; req: Request }
  | { type: "cancel"; id: number };

export type HelloMsg = {
  type: "hello";
  serverVersion: string;
  protocol: number;
  pid: number;
  arch: string;
  /** What the server knows beyond protocol 1 ("mergeModes", "patches"); older servers leave it out. */
  features?: string[];
};

export type ServerMsg =
  | HelloMsg
  | { type: "response"; id: number; result: RpcResult }
  | { type: "event"; event: Event }
  | { type: "progress"; id: number; line: string };

export type RpcResult =
  | { type: "ok"; value: Response }
  | { type: "err"; error: RpcError };

export type ErrorCode =
  | "noRepo"
  | "notARepo"
  | "notFound"
  | "gitFailed"
  | "conflict"
  | "badRequest"
  | "cancelled"
  | "internal"
  /** Sent by the app itself (never by the server) when the session is gone. */
  | "disconnected";

export interface RpcError {
  code: ErrorCode;
  /** Human-readable; for git failures this is git's stderr. */
  message: string;
}

// ───────────── requests ─────────────

export type DiffTarget =
  | { type: "unstaged" }
  | { type: "staged" }
  | { type: "commit"; sha: string }
  /** Between two revisions; `to: null` = work tree. */
  | { type: "range"; from: string; to: string | null };

export type PullMode = "default" | "fastForwardOnly" | "merge" | "rebase";
export type ResetMode = "soft" | "mixed" | "hard";
/** `default`: a plain merge. `squash`: changes staged, no commit. */
export type MergeMode = "default" | "noFf" | "ffOnly" | "squash";
/** `am`: commits (mail-formatted patches). `apply`: work-tree changes only. */
export type PatchMode = "am" | "apply";
/** Largest patch `applyPatch` accepts. */
export const MAX_PATCH = 20 * 1024 * 1024;
export type OperationAction = "abort" | "continue" | "skip";
export type ConflictSide = "ours" | "theirs";

// Fields marked `?` have #[serde(default)] on the server and may be left out.
export type Request =
  | { type: "ping" }
  | { type: "home" }
  | { type: "listDir"; path: string }
  | { type: "openRepo"; path: string }
  | { type: "refs" }
  /** `compact`: ask for the compact graph encoding (laneColors + bends; see expandCompactPage). */
  | { type: "log"; offset: number; limit: number; compact?: boolean }
  | { type: "findCommit"; sha: string }
  | { type: "search"; query: string; limit: number }
  /** Commits whose diff adds or removes `query` (`git log -S`; `regex`: `-G`). Cancellable; a server without it answers badRequest "cannot decode request". */
  | { type: "searchCode"; query: string; regex: boolean; ignoreCase: boolean; path: string | null; limit: number; allRefs?: boolean }
  | { type: "commitDetail"; sha: string }
  | { type: "status" }
  /** Hunk staging is refused while `ignoreWhitespace` is on. */
  | { type: "diff"; target: DiffTarget; path: string; ignoreWhitespace?: boolean }
  /** Files changed between two revisions; `to: null` = work tree. */
  | { type: "compare"; from: string; to: string | null }
  /** Commits that touched one path (follows renames), newest first. */
  | { type: "fileHistory"; path: string; limit: number }
  /** Where HEAD (`reference: null`) or a branch has been, newest first; empty without a reflog. */
  | { type: "reflog"; reference: string | null; limit: number }
  /** `rev: null` = work tree. */
  | { type: "blame"; path: string; rev: string | null }
  /** Raw file contents (base64). `rev`: null = work tree, ":" = index. */
  | { type: "blob"; rev: string | null; path: string; maxBytes: number; raw?: boolean }
  | { type: "stage"; paths: string[] }
  | { type: "unstage"; paths: string[] }
  /** `hunkId`: Hunk.id the client saw; the server answers Conflict when the diff moved on. */
  | { type: "stageHunk"; path: string; hunk: number; reverse: boolean; hunkId?: string | null }
  /** `lines` index into Hunk.lines of the matching Unstaged/Staged diff. */
  | { type: "stageLines"; path: string; hunk: number; lines: number[]; reverse: boolean; hunkId?: string | null }
  | { type: "discard"; paths: string[] }
  | { type: "discardHunk"; path: string; hunk: number; lines?: number[] | null; hunkId?: string | null }
  /** Appends a pattern to the repo's .gitignore. */
  | { type: "ignore"; pattern: string }
  /** `sign`: null = repo config, true = `-S`, false = `--no-gpg-sign`. */
  | { type: "commit"; message: string; amend: boolean; signOff?: boolean; noVerify?: boolean; sign?: boolean | null }
  /** Contents of the file named by commit.template, if any. */
  | { type: "commitTemplate" }
  | { type: "checkout"; branch: string }
  | { type: "cherryPick"; sha: string }
  | { type: "revert"; sha: string }
  | { type: "reset"; target: string; mode: ResetMode }
  | { type: "operation"; action: OperationAction }
  /** `git bisect`; one side may come later. The state arrives in `Status.bisect`. */
  | { type: "bisectStart"; bad?: string | null; good: string[] }
  /** `sha` default: HEAD, the commit being tested. */
  | { type: "bisectMark"; mark: BisectMarkKind; sha?: string | null }
  | { type: "bisectReset" }
  /** `git bisect next`: check out the commit to test again after a blocked checkout. */
  | { type: "bisectNext" }
  | { type: "resolveConflict"; path: string; side: ConflictSide }
  | { type: "rebase"; onto: string }
  /** Commits of `onto..HEAD` an interactive rebase would replay, oldest first. */
  | { type: "rebasePlan"; onto: string; keepMerges?: boolean }
  /** `git rebase -i <onto>` with `steps` as the todo list (every plan commit once). Streams. */
  | { type: "rebaseInteractive"; onto: string; steps: RebaseStep[]; keepMerges?: boolean }
  /** Empty `paths` = all. Streams (may fetch). */
  | { type: "submoduleUpdate"; paths: string[]; init: boolean; recursive: boolean }
  | { type: "submoduleSync"; paths: string[]; recursive: boolean }
  | { type: "worktrees" }
  | { type: "worktreeAdd"; path: string; branch: string | null; newBranch: boolean; start: string | null }
  | { type: "worktreeRemove"; path: string; force: boolean }
  | { type: "worktreePrune" }
  | { type: "lfsLocks" }
  | { type: "lfsLock"; path: string }
  | { type: "lfsUnlock"; path: string; force: boolean }
  /** Inside the work tree only; `stage` runs `git add`. */
  | { type: "writeFile"; path: string; contentBase64: string; stage: boolean }
  | { type: "flowConfig" }
  | { type: "flowInit"; main: string; develop: string; prefixes: FlowPrefixes }
  | { type: "flowStart"; kind: FlowKind; name: string; base?: string | null }
  | { type: "flowFinish"; kind: FlowKind; name: string; tagMessage?: string | null; deleteBranch: boolean }
  /** `message` set = annotated tag. */
  | { type: "createTag"; name: string; target: string; message: string | null }
  | { type: "deleteTag"; name: string }
  | { type: "pushTag"; name: string; remote: string | null; delete?: boolean }
  | { type: "addRemote"; name: string; url: string }
  | { type: "removeRemote"; name: string }
  | { type: "renameRemote"; from: string; to: string }
  | { type: "setRemoteUrl"; name: string; url: string }
  /** Empty lists reset. The server rebuilds and sends RefsChanged. */
  | { type: "setGraphFilter"; hidden: string[]; solo: string[] }
  /** Row order of the graph for this session; the server answers with RefsChanged. */
  | { type: "setGraphOrder"; order: GraphOrder }
  | { type: "scanRepos"; path: string; depth: number }
  | { type: "clone"; url: string; dir: string }
  | { type: "init"; path: string }
  | { type: "createBranch"; name: string; start: string | null; checkout: boolean }
  | { type: "deleteBranch"; name: string; force: boolean }
  | { type: "renameBranch"; from: string; to: string }
  /** `mode` other than default needs the `mergeModes` feature: an older server would ignore it. */
  | { type: "merge"; branch: string; mode?: MergeMode }
  /** Commits as an mbox (answered with `patch`). With `base`, `shas` is one tip and `base..tip` is exported. */
  | { type: "formatPatch"; shas: string[]; base?: string | null }
  /** `data`: the patch bytes, base64, at most `MAX_PATCH`. */
  | { type: "applyPatch"; data: string; mode?: PatchMode }
  /** `remote: null` with prune fetches all remotes. */
  /** `refspecs`: explicit refspecs (forge PR checkout); default = the remote's configured ones.
   *  `background`: nobody asked for it (auto fetch), so git fails instead of asking for a password. */
  | { type: "fetch"; remote: string | null; prune?: boolean; refspecs?: string[]; background?: boolean }
  | { type: "pull"; mode?: PullMode }
  /** `branch`: push this local branch instead of the current one. */
  | { type: "push"; force: boolean; setUpstream: boolean; tags?: boolean; branch?: string | null }
  /** `git push <remote> --delete <name>`. */
  | { type: "deleteRemoteBranch"; remote: string; name: string }
  | { type: "stashSave"; message: string | null; includeUntracked: boolean; paths?: string[] | null }
  | { type: "stashClear" }
  /** `sha`: the stash's sha; the server answers Conflict when the list moved. */
  | { type: "stashApply"; index: number; sha?: string | null }
  | { type: "stashPop"; index: number; sha?: string | null }
  | { type: "stashDrop"; index: number; sha?: string | null }
  /** Answered with `undo`. Ask again after every mutation and RefsChanged. */
  | { type: "undoInfo" }
  /** `id` must be the current entry's id (else Conflict). */
  | { type: "undo"; id: number }
  | { type: "redo"; id: number };

// ───────────── responses ─────────────

export type Response =
  | { type: "pong" }
  | { type: "home"; home: string; suggestions: string[] }
  | { type: "dir"; path: string; entries: DirEntry[] }
  | { type: "repo"; info: RepoInfo }
  | { type: "refs"; refs: Refs }
  /** `laneColors`: present when the rows are compact (arriving colors at the first row, by column). */
  | { type: "log"; total: number; offset: number; rows: GraphRow[]; laneColors?: (number | null)[] | null }
  | { type: "found"; row: number | null }
  | { type: "searchHits"; rows: number[] }
  /** `truncated`: there may be more (the limit, or with `timedOut` the server's time budget). */
  | { type: "searchCodeHits"; hits: CodeHit[]; truncated: boolean; timedOut: boolean; allRefs?: boolean }
  | { type: "commitDetail"; detail: CommitDetail }
  | { type: "status"; status: Status }
  /** `data`: the mbox, base64; `name`: a file name for it. */
  | { type: "patch"; name: string; data: string; commits: number }
  | { type: "diff"; diff: FileDiff }
  | { type: "compare"; files: FileChange[]; truncated: boolean }
  | { type: "history"; entries: HistoryEntry[] }
  | { type: "reflog"; entries: ReflogEntry[] }
  | { type: "blame"; lines: BlameLine[]; truncated: boolean }
  /** `data` is base64. */
  | { type: "blob"; data: string; size: number; truncated: boolean; lfs?: LfsBlob | null }
  | { type: "template"; text: string | null }
  | { type: "repos"; paths: string[] }
  | { type: "rebasePlan"; ontoSha: string; headSha: string; branch: string; commits: PlanCommit[]; lines?: PlanLine[] }
  | { type: "worktrees"; worktrees: Worktree[] }
  | { type: "lfsLocks"; locks: LfsLockInfo[] }
  | { type: "flowConfig"; config: FlowConfig | null }
  | { type: "undo"; undo: UndoEntry | null; redo: UndoEntry | null }
  | { type: "done"; summary: string | null };

export type RebaseAction = "pick" | "reword" | "squash" | "fixup" | "drop";

export interface RebaseStep {
  sha: string;
  action: RebaseAction;
  /** reword: required; squash: optional combined message; others: not allowed. */
  message?: string | null;
}

export interface PlanCommit {
  sha: string;
  short: string;
  summary: string;
  author: string;
  time: number;
  /** keepMerges plans: a merge commit, replayed as planned (never in steps). */
  merge?: boolean;
}

export type PlanLineKind = "pick" | "label" | "reset" | "merge" | "updateRef" | "other";

/** One line of a keepMerges plan (git's --rebase-merges todo). */
export interface PlanLine {
  kind: PlanLineKind;
  line: string;
  sha?: string | null;
  /** Consecutive picks share a segment; a commit may only move within its segment. */
  segment: number;
}

export type FlowKind = "feature" | "release" | "hotfix";

export interface FlowPrefixes {
  feature: string;
  release: string;
  hotfix: string;
  versionTag: string;
}

export interface FlowConfig {
  main: string;
  develop: string;
  prefixes: FlowPrefixes;
  /** "ratatosk" or "gitflow". */
  source: string;
  merge?: boolean;
}

export type SubmoduleStatus = "uninitialized" | "clean" | "modified" | "outOfDate";

export interface Submodule {
  path: string;
  name: string;
  url: string | null;
  recordedSha: string | null;
  headSha: string | null;
  status: SubmoduleStatus;
}

export interface Worktree {
  path: string;
  branch: string | null;
  head: string | null;
  detached?: boolean;
  bare?: boolean;
  locked: boolean;
  lockReason?: string | null;
  prunable: boolean;
  isMain: boolean;
  isCurrent: boolean;
}

export interface LfsInfo {
  installed: boolean;
  trackedPatterns: string[];
}

export interface LfsBlob {
  oid: string;
  size: number;
  smudged: boolean;
}

export interface LfsLockInfo {
  id: string;
  path: string;
  owner: string | null;
  lockedAt: string | null;
  ours: boolean | null;
}

export type SignatureStatus = "good" | "untrusted" | "bad" | "unknownKey" | "expired" | "revoked" | "none";

export interface SignatureInfo {
  status: SignatureStatus;
  signer?: string | null;
  key?: string | null;
}

export type UndoKind =
  | "commit"
  | "amend"
  | "checkout"
  | "createBranch"
  | "deleteBranch"
  | "renameBranch"
  | "reset"
  | "merge"
  | "cherryPick"
  | "revert"
  | "rebase"
  | "interactiveRebase"
  | "stashDrop"
  | "createTag"
  | "deleteTag"
  | "flowStart"
  | "flowFinish"
  | "applyPatch";

export interface UndoEntry {
  id: number;
  /** English, for logs; the UI builds its own text from kind + detail. */
  label: string;
  kind: UndoKind;
  time: number;
  detail?: string | null;
  /** Why undoing it now would be refused; null = looks possible. */
  blocked?: string | null;
}

export interface ReflogEntry {
  sha: string;
  /** `HEAD@{3}`, `main@{0}`: newest = 0. */
  selector: string;
  /** commit, amend, checkout, reset, rebase, merge, pull, cherry-pick, branch...; may be empty. */
  action: string;
  message: string;
  /** When the ref moved (unix seconds). */
  date: number;
  /** Reachable from HEAD, a branch or a tag, so the graph shows it. */
  reachable: boolean;
}

export interface HistoryEntry {
  sha: string;
  short: string;
  summary: string;
  author: string;
  time: number;
  /** Path at that commit (differs after renames). */
  path: string;
}

export interface BlameLine {
  sha: string;
  author: string;
  time: number;
  summary: string;
  lineNo: number;
  text: string;
}

export type ResponseOf<T extends Response["type"]> = Extract<Response, { type: T }>;

export interface DirEntry {
  name: string;
  isDir: boolean;
  /** Directory containing `.git`. */
  isRepo: boolean;
}

export interface RepoInfo {
  root: string;
  name: string;
  headBranch: string | null;
  headSha: string | null;
  commitCount: number;
  fileCount: number;
  /** "inotify" or "poll". */
  watchMode: string;
  /** Bare repository: no work tree, so no staging or commits. */
  bare?: boolean;
  submodules?: Submodule[];
  /** null when the repo doesn't use LFS. */
  lfs?: LfsInfo | null;
  /** Active graph order (older servers leave it out: topo). */
  order?: GraphOrder;
}

/** topo: branches kept together (--topo-order); commitDate / authorDate: newest first, parents still below children. */
export type GraphOrder = "topo" | "commitDate" | "authorDate";

export interface Refs {
  head: string | null;
  local: Branch[];
  remotes: Remote[];
  tags: Tag[];
  stashes: Stash[];
  submodules?: Submodule[];
}

export interface Branch {
  /** Short name, e.g. "main" or "origin/main". */
  name: string;
  sha: string;
  isHead: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  /** Lane color index of its tip. */
  color: number;
}

export interface Remote {
  name: string;
  url: string | null;
  branches: Branch[];
}

export interface Tag {
  name: string;
  sha: string;
}

export interface Stash {
  index: number;
  message: string;
  sha: string;
}

/**
 * One commit row of the graph. The dot sits at (`lane`, row centre). `down`
 * lists every segment between this row's centre and the next row's centre:
 * from column `from` at this row to column `to` at the next row.
 */
/** One commit found by searchCode. */
export interface CodeHit {
  sha: string;
  summary: string;
  author: string;
  /** Unix seconds (author time). */
  time: number;
}

export interface GraphRow {
  sha: string;
  short: string;
  parents: string[];
  summary: string;
  author: string;
  email: string;
  /** Unix seconds (author time). */
  time: number;
  lane: number;
  /** Palette index; stable per branch line. */
  color: number;
  down: Segment[];
  refs: RefLabel[];
  /**
   * Compact Log answers only: runs `[from, to, count, …]` of segments keeping the color arriving
   * at `from`. useRepo expands every page (expandCompactPage) before rows reach the graph.
   */
  bends?: number[];
}

export interface Segment {
  from: number;
  to: number;
  color: number;
}

export type RefKind = "head" | "local" | "remote" | "tag";

export interface RefLabel {
  name: string;
  kind: RefKind;
  color: number;
}

export interface CommitDetail {
  sha: string;
  parents: string[];
  author: string;
  email: string;
  time: number;
  committer: string;
  commitTime: number;
  /** Full message, summary line included. */
  message: string;
  files: FileChange[];
  /** True when `files` was cut short (commits touching a huge number of files). */
  filesTruncated: boolean;
  signature?: SignatureInfo | null;
}

export type ChangeKind =
  | "added"
  | "modified"
  | "deleted"
  | "renamed"
  | "copied"
  | "typeChanged"
  | "untracked"
  | "conflicted";

export interface FileChange {
  path: string;
  oldPath: string | null;
  kind: ChangeKind;
  /** null for binary files. */
  added: number | null;
  removed: number | null;
  /** Tracked by Git LFS. */
  lfs?: boolean;
  /** A submodule entry, with its state. */
  submodule?: SubmoduleStatus | null;
}

export type BisectMarkKind = "good" | "bad" | "skip";

/** A bisect in progress, read from git's own files. */
export interface BisectState {
  bad: string | null;
  good: string[];
  skipped: string[];
  /** HEAD: the commit being tested. */
  current: string | null;
  /** Commits left to test after this one. */
  remaining: number | null;
  steps: number | null;
  firstBad: string | null;
  /** Only skipped commits were left: the first bad one is among these. */
  suspects: string[];
  /** Branch (or commit) `bisectReset` returns to. */
  original: string | null;
  /** What the first bad commit can still be; absent above 2000 commits (or from an older server). */
  candidates?: string[] | null;
}

export interface Status {
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  staged: FileChange[];
  /** Includes untracked and conflicted files. */
  unstaged: FileChange[];
  operation: string | null;
  /** A `merge --squash` waits to be committed; `operation` abort takes it back. */
  squash?: boolean;
  bisect?: BisectState | null;
}

export interface FileDiff {
  path: string;
  oldPath: string | null;
  binary: boolean;
  truncated: boolean;
  hunks: Hunk[];
  /** The hunks are LFS pointer texts. */
  lfs?: boolean;
}

export interface Hunk {
  /** Short hash of header + lines; echo it back so a stale click can't hit the wrong hunk. */
  id: string;
  /** False when the hunk was cut by truncation (or is a conflict view): never stage it. */
  complete: boolean;
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export type LineKind = "context" | "add" | "remove" | "noNewline";

export interface DiffLine {
  kind: LineKind;
  oldNo: number | null;
  newNo: number | null;
  text: string;
}

// ───────────── events ─────────────

export type Event =
  | { type: "workTreeChanged"; paths: string[] }
  | { type: "indexChanged" }
  | { type: "refsChanged"; total: number }
  | { type: "watchDegraded"; reason: string };
