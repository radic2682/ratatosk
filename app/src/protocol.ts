// Mirror of crates/protocol/src/lib.rs. Keep in sync.
// JSON shape: enums internally tagged by "type", fields camelCase.
// Rust Option<T> serializes as `null` (no skip_serializing_if), so optional
// fields are typed `T | null`.

export const PROTOCOL_VERSION = 1;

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
  | { type: "commit"; sha: string };

export type Request =
  | { type: "ping" }
  | { type: "home" }
  | { type: "listDir"; path: string }
  | { type: "openRepo"; path: string }
  | { type: "refs" }
  | { type: "log"; offset: number; limit: number }
  | { type: "findCommit"; sha: string }
  | { type: "search"; query: string; limit: number }
  | { type: "commitDetail"; sha: string }
  | { type: "status" }
  | { type: "diff"; target: DiffTarget; path: string }
  | { type: "stage"; paths: string[] }
  | { type: "unstage"; paths: string[] }
  | { type: "stageHunk"; path: string; hunk: number; reverse: boolean }
  | { type: "discard"; paths: string[] }
  | { type: "commit"; message: string; amend: boolean }
  | { type: "checkout"; branch: string }
  | { type: "createBranch"; name: string; start: string | null; checkout: boolean }
  | { type: "deleteBranch"; name: string; force: boolean }
  | { type: "renameBranch"; from: string; to: string }
  | { type: "merge"; branch: string }
  | { type: "fetch"; remote: string | null }
  | { type: "pull" }
  | { type: "push"; force: boolean; setUpstream: boolean }
  | { type: "stashSave"; message: string | null; includeUntracked: boolean }
  | { type: "stashApply"; index: number }
  | { type: "stashPop"; index: number }
  | { type: "stashDrop"; index: number };

// ───────────── responses ─────────────

export type Response =
  | { type: "pong" }
  | { type: "home"; home: string; suggestions: string[] }
  | { type: "dir"; path: string; entries: DirEntry[] }
  | { type: "repo"; info: RepoInfo }
  | { type: "refs"; refs: Refs }
  | { type: "log"; total: number; offset: number; rows: GraphRow[] }
  | { type: "found"; row: number | null }
  | { type: "searchHits"; rows: number[] }
  | { type: "commitDetail"; detail: CommitDetail }
  | { type: "status"; status: Status }
  | { type: "diff"; diff: FileDiff }
  | { type: "done"; summary: string | null };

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
}

export interface Refs {
  head: string | null;
  local: Branch[];
  remotes: Remote[];
  tags: Tag[];
  stashes: Stash[];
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
}

export interface FileDiff {
  path: string;
  oldPath: string | null;
  binary: boolean;
  truncated: boolean;
  hunks: Hunk[];
}

export interface Hunk {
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
