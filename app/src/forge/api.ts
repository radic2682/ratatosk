// Forge (GitHub, GitLab, Gitea/Forgejo) bridge. Requests run in the Rust backend
// (app/src-tauri/src/forge); the UI never sees a token. In the browser and in tests a mock
// stands in (bridge/mock/forge, loaded on demand). Opt-in: no command here touches the network until an
// account is connected, and detect() never does.
import { isTauri } from "../bridge";

export type ForgeKind = "github" | "gitlab" | "gitea";
export type PrState = "open" | "closed" | "merged";
export type CheckState = "success" | "failure" | "pending" | "none";
export type ReviewState = "approved" | "changesRequested" | "none";
export type ListState = "open" | "closed" | "all";

export interface Account {
  id: string;
  kind: ForgeKind;
  baseUrl: string;
  login: string;
  /** Extra host names (ssh aliases) that mean this server in remotes. */
  hosts: string[];
}

/** One repository of a connected account (Clone dialog list). */
export interface ForgeRepo {
  /** owner/name; GitLab: the full path. */
  fullName: string;
  description: string | null;
  private: boolean;
  fork: boolean;
  archived: boolean;
  sshUrl: string;
  httpsUrl: string;
  /** ISO 8601. */
  updatedAt: string;
  webUrl: string | null;
}

export interface RemoteIn {
  name: string;
  url: string | null;
}

export interface RemoteForge {
  name: string;
  url: string;
  host: string;
  kind: ForgeKind | null;
  accountId: string | null;
  repo: string | null;
  webUrl: string | null;
}

export interface PrSummary {
  number: number;
  title: string;
  author: string;
  state: PrState;
  draft: boolean;
  head: string;
  base: string;
  headSha: string | null;
  updatedAt: string;
  webUrl: string | null;
  checks: CheckState | null;
  comments: number | null;
}

export interface Check {
  name: string;
  state: CheckState;
  url: string | null;
}

export interface PrDetail extends PrSummary {
  body: string;
  createdAt: string;
  review: ReviewState;
  checkList: Check[];
  commentCount: number;
  additions: number | null;
  deletions: number | null;
  changedFiles: number | null;
  mergeable: boolean | null;
  headRepo: string | null;
}

export interface Issue {
  number: number;
  title: string;
  author: string;
  state: string;
  labels: string[];
  comments: number;
  updatedAt: string;
  webUrl: string | null;
}

export interface Listed<T> {
  items: T[];
  truncated: boolean;
}

export interface CheckoutPlan {
  number: number;
  /** The forge's own ref for the PR head (informational). */
  refspec: string;
  /** Remote to fetch (existing, or addRemote.name). */
  remote: string;
  addRemote: { name: string; url: string } | null;
  /** Explicit refspecs for Fetch, e.g. +refs/pull/7/head:refs/remotes/origin/pr/7; empty = the remote's own. */
  fetchRefspecs: string[];
  /** remote/… to start the local branch from. */
  remoteBranch: string;
  /** Suggested local branch name (the source branch). */
  branch: string;
  /** The source repository route, when the PR ref can't be fetched. */
  fallback?: { remote: string; addRemote?: { name: string; url: string } | null; remoteBranch: string } | null;
}

export interface NewPr {
  remoteUrl: string;
  headRemoteUrl: string | null;
  head: string;
  base: string;
  title: string;
  body: string;
  draft: boolean;
}

// ───────────── review ─────────────

export type DiffSide = "old" | "new";
export type Verdict = "approved" | "changesRequested" | "commented";

export interface PrComment {
  id: string;
  author: string;
  /** Markdown source (untrusted). */
  body: string;
  createdAt: string;
  /** Set when this entry is a submitted review. */
  verdict: Verdict | null;
}

/** A comment, or a comment with its replies. With `path` it sits on a diff line. */
export interface PrThread {
  id: string;
  path: string | null;
  oldPath: string | null;
  line: number | null;
  side: DiffSide;
  outdated: boolean;
  resolved: boolean;
  canReply: boolean;
  comments: PrComment[];
}

export interface Conversation {
  threads: PrThread[];
  truncated: boolean;
}

export interface PrFile {
  path: string;
  oldPath: string | null;
  status: "added" | "modified" | "deleted" | "renamed";
  additions: number;
  deletions: number;
  /** Unified diff hunks; null for binary or too large files. */
  patch: string | null;
  binary: boolean;
}

export interface PrFiles {
  files: PrFile[];
  truncated: boolean;
}

/** A diff line: `oldLine` only for a removed line, `newLine` only for an added one. */
export interface LineRef {
  path: string;
  oldPath: string | null;
  oldLine: number | null;
  newLine: number | null;
}

export interface LineComment extends LineRef {
  body: string;
}

export interface NewComment {
  remoteUrl: string;
  number: number;
  body: string;
  headSha: string | null;
  at: LineRef | null;
  threadId: string | null;
}

export type ReviewEvent = "approve" | "requestChanges" | "comment";

export interface NewReview {
  remoteUrl: string;
  number: number;
  event: ReviewEvent;
  body: string;
  headSha: string;
  comments: LineComment[];
}

/** GitLab takes a review piece by piece, so part of it can be posted when `failed` is set. */
export interface Submitted {
  posted: number;
  bodyPosted: boolean;
  failed?: ForgeError;
}

/** One Launchpad entry (a PR or an issue) on some repository of an account. */
export interface LpItem {
  repo: string;
  number: number;
  title: string;
  author: string;
  updatedAt: string;
  webUrl: string | null;
  draft: boolean;
  isPr: boolean;
  checks: CheckState | null;
  review: ReviewState | null;
  labels: string[];
  /** A remote URL on the account's server, for prDetail. */
  remoteUrl: string;
}

export interface LpAccount {
  accountId: string;
  kind: ForgeKind;
  baseUrl: string;
  login: string;
  reviewRequested: LpItem[];
  mine: LpItem[];
  issues: LpItem[];
  truncated: boolean;
  error: ForgeError | null;
}

export interface Launchpad {
  accounts: LpAccount[];
}

export type ForgeErrorCode =
  | "noAccount"
  | "auth"
  | "forbidden"
  | "notFound"
  | "rateLimited"
  | "network"
  | "timeout"
  | "invalid"
  | "conflict"
  | "server"
  | "storage"
  | "cancelled";

export interface ForgeError {
  code: ForgeErrorCode;
  message: string;
  /** The server's own text: untrusted, shown as text under 자세히. */
  detail?: string;
  retryAfter?: number;
}

/** A profile photo lookup (설정 → 그래프 → 프로필 사진: 연결한 계정). */
export interface AvatarQuery {
  email: string;
  /** A commit by this author in the open repository (GitHub and Gitea look it up). */
  sha: string | null;
  /** The open repository's remotes; only those on a connected account's server are used. */
  remoteUrls: string[];
  size: number;
}

export interface ForgeApi {
  accounts(): Promise<Account[]>;
  addAccount(kind: ForgeKind, baseUrl: string, token: string, hosts: string[]): Promise<Account>;
  removeAccount(id: string): Promise<void>;
  setAccountHosts(id: string, hosts: string[]): Promise<Account>;
  detect(remotes: RemoteIn[]): Promise<RemoteForge[]>;
  listPrs(remoteUrl: string, state?: ListState): Promise<Listed<PrSummary>>;
  prDetail(remoteUrl: string, number: number): Promise<PrDetail>;
  createPr(pr: NewPr): Promise<PrSummary>;
  prComments(remoteUrl: string, number: number): Promise<Conversation>;
  prFiles(remoteUrl: string, number: number): Promise<PrFiles>;
  addPrComment(input: NewComment): Promise<void>;
  submitReview(input: NewReview): Promise<Submitted>;
  listIssues(remoteUrl: string, state?: ListState): Promise<Listed<Issue>>;
  checkoutPr(remoteUrl: string, number: number, remotes: RemoteIn[]): Promise<CheckoutPlan>;
  /** Review requests, own PRs and assigned issues across every connected account. */
  launchpad(): Promise<Launchpad>;
  /** The account's repositories, newest first. Cached ~2 min in the backend; `refresh` skips the cache. */
  listRepos(accountId: string, refresh?: boolean): Promise<ForgeRepo[]>;
  /** A `data:` URL (or, in the mock, an image URL), or null for no photo. Never rejects for "no photo". */
  avatar(q: AvatarQuery): Promise<string | null>;
  /** Clones the repository into the app's view cache (first time) or fetches it, and says where it is (read-only view). */
  openView(accountId: string, fullName: string): Promise<ViewOpened>;
  /** Stops a running openView of this repository; that call then rejects with code "cancelled". */
  cancelView(accountId: string, fullName: string): Promise<void>;
}

/** Where a read-only view's bare copy is; open it with the local server's openRepo. */
export interface ViewOpened {
  path: string;
}

async function tauriApi(): Promise<ForgeApi> {
  const { invoke } = await import("@tauri-apps/api/core");
  return {
    accounts: () => invoke("forge_accounts"),
    addAccount: (kind, baseUrl, token, hosts) => invoke("forge_add_account", { kind, baseUrl, token, hosts }),
    removeAccount: (id) => invoke("forge_remove_account", { id }),
    setAccountHosts: (id, hosts) => invoke("forge_set_account_hosts", { id, hosts }),
    detect: (remotes) => invoke("forge_detect", { remotes }),
    listPrs: (remoteUrl, state = "open") => invoke("forge_list_prs", { remoteUrl, prState: state }),
    prDetail: (remoteUrl, number) => invoke("forge_pr_detail", { remoteUrl, number }),
    createPr: (pr) => invoke("forge_create_pr", { ...pr }),
    prComments: (remoteUrl, number) => invoke("forge_pr_comments", { remoteUrl, number }),
    prFiles: (remoteUrl, number) => invoke("forge_pr_files", { remoteUrl, number }),
    addPrComment: (input) => invoke("forge_add_pr_comment", { input }),
    submitReview: (input) => invoke("forge_submit_review", { input }),
    listIssues: (remoteUrl, state = "open") => invoke("forge_list_issues", { remoteUrl, issueState: state }),
    checkoutPr: (remoteUrl, number, remotes) => invoke("forge_checkout_pr", { remoteUrl, number, remotes }),
    launchpad: () => invoke("forge_launchpad"),
    listRepos: (accountId, refresh = false) => invoke("forge_list_repos", { accountId, refresh }),
    avatar: (q) => invoke("forge_avatar", { email: q.email, sha: q.sha, remoteUrls: q.remoteUrls, size: q.size }),
    openView: (accountId, fullName) => invoke("forge_open_view", { accountId, fullName }),
    cancelView: (accountId, fullName) => invoke("forge_cancel_view", { accountId, fullName }),
  };
}

let impl: Promise<ForgeApi> | null = null;
const get = () => (impl ??= isTauri ? tauriApi() : import("../bridge/mock/forge").then((m) => m.createMockForge()));

/** For tests: swap the implementation. */
export function setForgeApi(api: ForgeApi | null) {
  impl = api ? Promise.resolve(api) : null;
}

const listeners = new Set<() => void>();
/** Accounts changed (added, removed, hosts edited): open repos detect again. */
export function onAccountsChanged(fn: () => void) {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}
const changed = <T>(v: T) => {
  listeners.forEach((f) => f());
  return v;
};

export const forge: ForgeApi = {
  accounts: async () => (await get()).accounts(),
  addAccount: async (...a) => changed(await (await get()).addAccount(...a)),
  removeAccount: async (id) => changed(await (await get()).removeAccount(id)),
  setAccountHosts: async (...a) => changed(await (await get()).setAccountHosts(...a)),
  detect: async (r) => (await get()).detect(r),
  listPrs: async (...a) => (await get()).listPrs(...a),
  prDetail: async (...a) => (await get()).prDetail(...a),
  createPr: async (pr) => (await get()).createPr(pr),
  prComments: async (...a) => (await get()).prComments(...a),
  prFiles: async (...a) => (await get()).prFiles(...a),
  addPrComment: async (i) => (await get()).addPrComment(i),
  submitReview: async (i) => (await get()).submitReview(i),
  listIssues: async (...a) => (await get()).listIssues(...a),
  checkoutPr: async (...a) => (await get()).checkoutPr(...a),
  launchpad: async () => (await get()).launchpad(),
  listRepos: async (...a) => (await get()).listRepos(...a),
  avatar: async (q) => (await get()).avatar(q),
  openView: async (...a) => (await get()).openView(...a),
  cancelView: async (...a) => (await get()).cancelView(...a),
};

/** Whatever a forge call rejected with, as a ForgeError. */
export function toForgeError(e: unknown): ForgeError {
  if (e && typeof e === "object" && typeof (e as ForgeError).code === "string" && typeof (e as ForgeError).message === "string") return e as ForgeError;
  if (typeof e === "string") {
    try {
      const v = JSON.parse(e);
      if (v && typeof v.code === "string") return v as ForgeError;
    } catch {
      /* plain text */
    }
    return { code: "server", message: e };
  }
  return { code: "server", message: e instanceof Error ? e.message : String(e) };
}
