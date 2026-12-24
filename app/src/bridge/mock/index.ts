// Mock bridge used when the UI runs outside Tauri (plain `vite` in a browser).
// Simulates hosts, prompts, the bootstrap upload, a server file tree, repos,
// streaming progress and watcher events.
import pkg from "../../../package.json";
import type { DirEntry, Event, HelloMsg, Request, Response, RpcError, UndoKind } from "../../protocol";
import type {
  Bridge,
  ConnectionPayload,
  HostEntry,
  ProgressPayload,
  PromptClosedPayload,
  PromptPayload,
  RepoEventPayload,
  TerminalPayload,
  UpdateProgress,
} from "../types";
import { LOCAL_TARGET } from "../../protocol";
import { base64ToBytes, textToPatch } from "../../core/patch";
import { createLocalFs, type LocalFs } from "./local";
import { createMockTerminals } from "./terminal";
import { PNG_AFTER, PNG_BEFORE } from "./images";
import { MockRepo, type RepoKind } from "./repo";

type Listener<T> = (p: T) => void;

const BASE_HOSTS: HostEntry[] = [
  { alias: "dev-server", hostname: "dev.example.com", user: "dev", port: null, proxyJump: null },
  { alias: "gpu-box", hostname: "gpu.example.com", user: "dev", port: 2222, proxyJump: null },
  { alias: "build-01", hostname: "10.0.12.7", user: "ci", port: null, proxyJump: "bastion" },
  { alias: "legacy-nas", hostname: "nas.example.com", user: "admin", port: null, proxyJump: null },
  { alias: "offline-box", hostname: "offline.example.com", user: "dev", port: null, proxyJump: null },
];

// `&manyhosts` adds 15 more (web-, db-, cache-, worker- groups) for the long-list behaviour of the connect screen.
const many = (prefix: string, n: number, user: string): HostEntry[] =>
  Array.from({ length: n }, (_, i) => {
    const id = `${prefix}-${String(i + 1).padStart(2, "0")}`;
    return { alias: id, hostname: `${id}.example.test`, user, port: null, proxyJump: null };
  });
const HOSTS: HostEntry[] =
  typeof location !== "undefined" && location.hash.includes("manyhosts") ? [...BASE_HOSTS, ...many("web", 5, "deploy"), ...many("db", 4, "dba"), ...many("cache", 3, "ops"), ...many("worker", 3, "ops")] : BASE_HOSTS;

const REPO_KINDS: Record<string, RepoKind> = {
  "projects/ratatosk": "big",
  "projects/ml-pipeline": "medium",
  "projects/firmware": "merge",
  "projects/empty-repo": "empty",
  "projects/octopus": "wide",
  "projects/archive/old-site": "medium",
  "/srv/git/infra": "detached",
  "/srv/git/docs-site": "medium",
};

// Directory tree relative to $HOME (absolute paths start with "/").
const TREE: Record<string, DirEntry[]> = {
  "": [
    d("projects"),
    d("notes"),
    d("downloads"),
    d(".config"),
    f(".bashrc"),
    f("todo.txt"),
  ],
  projects: [
    r("ratatosk"),
    r("ml-pipeline"),
    r("firmware"),
    r("empty-repo"),
    r("octopus"),
    d("archive"),
    d("playground"),
    f("README.md"),
  ],
  "projects/archive": [r("old-site")],
  "projects/playground": [d("scratch"), f("a.out"), f("main.c")],
  "projects/playground/scratch": [],
  notes: [f("2026-11.md"), f("ideas.md")],
  downloads: [],
  ".config": [d("git"), d("nvim")],
  ".config/git": [f("config")],
  ".config/nvim": [f("init.lua")],
  "/srv": [d("git")],
  "/srv/git": [r("infra"), r("docs-site")],
  "/opt": [d("tools")],
  "/opt/tools": [],
  "/": [d("home"), d("opt"), d("srv"), d("tmp")],
  "/tmp": [],
};
function d(name: string): DirEntry {
  return { name, isDir: true, isRepo: false };
}
function r(name: string): DirEntry {
  return { name, isDir: true, isRepo: true };
}
function f(name: string): DirEntry {
  return { name, isDir: false, isRepo: false };
}

interface Session {
  id: string;
  target: string;
  home: string;
  /** This computer: Windows-style paths from the local folder tree (no ssh). */
  local?: LocalFs;
  repo: MockRepo | null;
  timer: number | null;
  closed: boolean;
  nextReq: number;
  cancelled: Set<string>;
}

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));
/**
 * End-to-end tests (app/e2e) set `window.__RATATOSK_E2E__` before the page loads: no fake
 * server-side changes on a timer and fixed short delays, so every run sees the same states.
 */
export const e2e = typeof window !== "undefined" && !!(window as unknown as { __RATATOSK_E2E__?: boolean }).__RATATOSK_E2E__;
/** A delay with jitter outside tests; tests get the fixed base. */
const jitter = (base: number, spread: number) => (e2e ? base : base + Math.random() * spread);
const err = (code: RpcError["code"], message: string): RpcError => ({ code, message });

/** What Hello offers; `#oldserver` answers like a server program from before these existed. */
const mockFeatures = () => (location.hash.includes("oldserver") ? [] : ["mergeModes", "patches"]);

export interface MockControls {
  /** Every request the app sent, oldest first (browser tests only: `__RATATOSK_E2E__`). */
  requests: Request[];
  /** Fire a fake server-side file change now. */
  fireChange(sessionId?: string): void;
  /** Simulate the ssh process dying. */
  drop(sessionId?: string): void;
  /** Toggle slow responses (for loading states). */
  setSlow(on: boolean): void;
  /** While on, `ping` never answers (a stopped server); turning it off answers the waiting pings. */
  stall(on: boolean): void;
  /** Someone else stashed on the server: the list moves without any event (stale-index tests). */
  pushStashQuietly(sessionId?: string): void;
  /** Someone else pushed `n` commits onto HEAD (every open repo without an id): the graph reloads with a refsChanged event. */
  addCommits(n: number, sessionId?: string): void;
}

export interface MockOptions {
  /**
   * The built-in example repo (예제 저장소로 둘러보기): connects at once with no prompts or
   * upload, sends no fake server-side changes, and leaves the dev controls alone.
   */
  demo?: boolean;
}

export function createMockBridge(opts: MockOptions = {}): Bridge & { controls: MockControls } {
  const demoMode = !!opts.demo;
  const repoL = new Set<Listener<RepoEventPayload>>();
  const progL = new Set<Listener<ProgressPayload>>();
  const promptL = new Set<Listener<PromptPayload>>();
  const connL = new Set<Listener<ConnectionPayload>>();
  const updL = new Set<Listener<UpdateProgress>>();
  const closedL = new Set<Listener<PromptClosedPayload>>();
  const termL = new Set<Listener<TerminalPayload>>();
  const terminals = createMockTerminals((p) => termL.forEach((l) => l(p)));
  const sessions = new Map<string, Session>();
  const prompts = new Map<string, (answer: string | null) => void>();
  const uploaded = new Set<string>();
  const knownHosts = new Set([...HOSTS.map((h) => h.alias), "passphrase.example.com", "banner.example.com"]);
  const repos = new Map<string, MockRepo>(); // keep state across reconnects
  const localFs = createLocalFs();
  let seq = 0;
  let slow = false;
  let stalled = false;
  let stallWaiters: (() => void)[] = [];

  const emitConn = (p: ConnectionPayload) => connL.forEach((l) => l(p));
  const emitRepo = (sessionId: string, event: Event) => repoL.forEach((l) => l({ sessionId, event }));

  function ask(sessionId: string, sessionTarget: string, kind: PromptPayload["kind"], text: string, secret: boolean): Promise<string | null> {
    const promptId = `p${++seq}`;
    return new Promise((resolve) => {
      prompts.set(promptId, resolve);
      setTimeout(() => {
        if (!prompts.has(promptId)) return;
        prompts.delete(promptId);
        closedL.forEach((l) => l({ promptId }));
        resolve(null);
      }, 120000);
      setTimeout(() => promptL.forEach((l) => l({ promptId, sessionId, sessionTarget, kind, text, secret })), 0);
    });
  }

  function expand(s: Session, path: string): string {
    let p = path.trim() || "~";
    if (p === "~") p = s.home;
    else if (p.startsWith("~/")) p = s.home + p.slice(1);
    const parts: string[] = [];
    for (const seg of p.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") parts.pop();
      else parts.push(seg);
    }
    return "/" + parts.join("/");
  }

  function treeKey(s: Session, abs: string): string | null {
    if (abs === s.home) return "";
    if (abs.startsWith(s.home + "/")) return abs.slice(s.home.length + 1);
    return abs;
  }

  function startWatcher(s: Session) {
    if (s.timer) clearInterval(s.timer);
    if (demoMode || e2e) return;
    const demo = location.hash.includes("demo=");
    const tick = () => {
      if (!s.repo || s.closed) return;
      const paths = s.repo.externalChange();
      emitRepo(s.id, { type: "workTreeChanged", paths });
    };
    setTimeout(tick, demo ? 1800 : 6000);
    s.timer = window.setInterval(tick, demo ? 600000 : 20000 + Math.random() * 10000);
  }

  async function emitLater(s: Session, events: Event[]) {
    await sleep(150); // watcher debounce
    if (!s.closed) for (const e of events) emitRepo(s.id, e);
  }

  async function stream(s: Session, cid: string | undefined, lines: string[]): Promise<number> {
    const id = ++s.nextReq;
    for (const line of lines) {
      await sleep(e2e ? (slow ? 600 : 40) : jitter(220, 200));
      if (s.closed) throw err("internal", "연결이 끊겼습니다");
      if (cid && s.cancelled.has(cid)) throw err("cancelled", "취소했습니다");
      progL.forEach((l) => l({ sessionId: s.id, requestId: id, clientId: cid ?? null, line }));
    }
    return id;
  }

  async function handle(s: Session, req: Request, cid?: string): Promise<Response> {
    // Undo history: mutations that the server records.
    const undoable: Partial<Record<Request["type"], (r: Request) => [UndoKind, string | null]>> = {
      commit: (r) => [(r as { amend: boolean }).amend ? "amend" : "commit", (r as { message: string }).message.split("\n")[0]],
      checkout: (r) => ["checkout", (r as { branch: string }).branch],
      createBranch: (r) => ["createBranch", (r as { name: string }).name],
      deleteBranch: (r) => ["deleteBranch", (r as { name: string }).name],
      renameBranch: (r) => ["renameBranch", (r as { to: string }).to],
      reset: (r) => ["reset", (r as { target: string }).target],
      merge: (r) => ["merge", (r as { branch: string }).branch],
      cherryPick: (r) => ["cherryPick", (r as { sha: string }).sha.slice(0, 7)],
      applyPatch: () => ["applyPatch", null],
      revert: (r) => ["revert", (r as { sha: string }).sha.slice(0, 7)],
      rebase: (r) => ["rebase", (r as { onto: string }).onto],
      rebaseInteractive: (r) => ["interactiveRebase", (r as { onto: string }).onto],
      createTag: (r) => ["createTag", (r as { name: string }).name],
      deleteTag: (r) => ["deleteTag", (r as { name: string }).name],
    };
    if (e2e) bridge.controls.requests.push(req);
    // A squash or `git apply` leaves HEAD where it was: nothing to take back.
    const keepsHead = (req.type === "merge" && req.mode === "squash") || (req.type === "applyPatch" && req.mode === "apply");
    const rec = s.repo && !keepsHead && undoable[req.type] ? { before: s.repo.snapshot(), meta: undoable[req.type]!(req) } : null;
    const res = await handleInner(s, req, cid);
    if (rec && res.type === "done" && s.repo) s.repo.record(rec.meta[0], rec.meta[1], rec.before);
    return res;
  }

  async function handleInner(s: Session, req: Request, cid?: string): Promise<Response> {
    const repo = () => {
      if (!s.repo) throw err("noRepo", "열린 저장소가 없습니다");
      return s.repo;
    };
    const done = (events: Event[], summary: string | null = null): Response => {
      void emitLater(s, events);
      return { type: "done", summary };
    };
    switch (req.type) {
      case "undoInfo":
        return { type: "undo", ...repo().undoInfo() };
      case "undo":
        return done(repo().undo(req.id, false));
      case "redo":
        return done(repo().undo(req.id, true));
      case "rebasePlan":
        await sleep(200);
        return { type: "rebasePlan", ...repo().rebasePlan(req.onto, !!req.keepMerges) };
      case "rebaseInteractive": {
        await stream(s, cid, ["Rebasing (1/3)", "Rebasing (2/3)", "Rebasing (3/3)", "Successfully rebased and updated refs/heads/" + (repo().info().headBranch ?? "HEAD") + "."]);
        return done(repo().rebaseInteractive(req.onto, req.steps, !!req.keepMerges));
      }
      case "ping":
        if (stalled) await new Promise<void>((r) => stallWaiters.push(r));
        return { type: "pong" };
      case "home":
        if (s.local) return { type: "home", home: s.home, suggestions: [`${s.home}\\projects`] };
        return { type: "home", home: s.home, suggestions: ["~/projects", "/srv/git", "/opt"] };
      case "listDir": {
        if (s.local) {
          const hit = s.local.list(req.path);
          if (!hit) throw err("notFound", `cannot open directory\n${req.path}: The system cannot find the path specified.`);
          return { type: "dir", ...hit };
        }
        const abs = expand(s, req.path);
        if (abs === "/home") return { type: "dir", path: abs, entries: [d(s.home.split("/").pop()!)] };
        const key = treeKey(s, abs);
        if (key !== null && REPO_KINDS[key] && !(key in TREE)) return { type: "dir", path: abs, entries: [d(".git"), f("README.md"), d("src")] };
        if (key === null || !(key in TREE)) throw err("notFound", `${abs}: No such file or directory`);
        return { type: "dir", path: abs, entries: TREE[key] };
      }
      case "openRepo": {
        if (s.local) {
          const abs = s.local.norm(req.path);
          const kind = s.local.kind(abs);
          if (!kind) throw err("notARepo", `not a git repository\n${abs}`);
          await sleep(slow ? 1500 : 240);
          const id = `${s.target}:${abs}`;
          let rp = repos.get(id);
          if (!rp) repos.set(id, (rp = new MockRepo(abs, kind)));
          s.repo = rp;
          startWatcher(s);
          return { type: "repo", info: rp.info() };
        }
        const abs = expand(s, req.path);
        const key = treeKey(s, abs);
        // "#demo=extras": the clean submodule vendor/lib opens as a repo of its own (new-tab flow).
        const kind = key !== null ? (REPO_KINDS[key] ?? (key === "projects/ratatosk/vendor/lib" && location.hash.includes("demo=extras") ? "medium" : undefined)) : undefined;
        if (!kind) throw err("notARepo", `fatal: not a git repository: ${abs}`);
        await sleep(slow ? 1500 : 240);
        const id = `${s.target}:${abs}`;
        let rp = repos.get(id);
        if (!rp) {
          repos.set(id, (rp = new MockRepo(abs, kind)));
          if (location.hash.includes("&rebasing")) rp.asRebase();
          if (/demo=bisect\b/.test(location.hash) && kind === "big") rp.seedBisect(location.hash.includes("demo=bisect-done"));
          // `&clean`: nothing uncommitted (bisect refuses a changed tree).
          else if (location.hash.includes("&clean")) rp.files = [];
        }
        s.repo = rp;
        startWatcher(s);
        if (rp.watchMode === "poll")
          setTimeout(() => emitRepo(s.id, { type: "watchDegraded", reason: "inotify 감시 한도(8192)를 넘었습니다" }), 400);
        return { type: "repo", info: rp.info() };
      }
      case "refs":
        return { type: "refs", refs: repo().refs() };
      case "log":
        if (slow) await sleep(900);
        if (req.offset > 0 && location.hash.includes("demo=loading")) await new Promise(() => {});
        return { type: "log", ...repo().log(req.offset, req.limit, !!req.compact) };
      case "findCommit":
        return { type: "found", row: repo().findCommit(req.sha) };
      case "search":
        return { type: "searchHits", rows: repo().search(req.query, req.limit) };
      case "searchCode": {
        // Flags for looking at states: &codeslow never finishes, &codemore and &codetimeout cut the
        // list short, &oldserver is a server from before this request.
        const flag = (name: string) => location.hash.includes(`&${name}`);
        if (flag("oldserver")) throw err("badRequest", "cannot decode request\nunknown variant `searchCode`");
        if (req.regex) {
          try {
            new RegExp(req.query);
          } catch {
            throw err("gitFailed", "fatal: invalid regex: " + req.query);
          }
        }
        for (let i = 0; i < 8 || flag("codeslow"); i++) {
          await sleep(e2e ? 100 : 180);
          if (s.closed) throw err("internal", "연결이 끊겼습니다");
          if (cid && s.cancelled.has(cid)) throw err("cancelled", "취소했습니다");
        }
        // &oldrefs: a server that ignores `allRefs`.
        const allRefs = !!req.allRefs && !flag("oldrefs");
        const hits = repo().searchCode(req.query, flag("codemore") ? 8 : req.limit, allRefs);
        const timedOut = flag("codetimeout");
        return { type: "searchCodeHits", hits, truncated: timedOut || flag("codemore"), timedOut, ...(allRefs ? { allRefs } : {}) };
      }
      case "commitDetail":
        return { type: "commitDetail", detail: repo().commitDetail(req.sha) };
      case "status":
        return { type: "status", status: repo().status() };
      case "diff":
        return { type: "diff", diff: repo().diff(req.target, req.path) };
      case "compare":
        return { type: "compare", ...repo().compare(req.from, req.to) };
      case "reflog":
        return { type: "reflog", entries: repo().reflog(req.reference, req.limit) };
      case "fileHistory":
        return { type: "history", entries: repo().fileHistory(req.path, req.limit) };
      case "blame":
        return { type: "blame", ...repo().blame(req.path) };
      case "blob": {
        if (req.rev === ":1" || req.rev === ":2" || req.rev === ":3") {
          const text = repo().conflictStage(req.path, req.rev);
          if (text === null) throw err("notFound", `no stage ${req.rev} for ${req.path}`);
          // `&bom`: the file starts with a byte order mark. `&euckr`: it is EUC-KR text. `&bigfile`: over the limit.
          const lead = location.hash.includes("&bom") ? "\xef\xbb\xbf" : location.hash.includes("&euckr") ? "// \xc7\xd1\xb1\xdb\n" : "";
          const data = btoa(lead + String.fromCharCode(...new TextEncoder().encode(text)));
          return { type: "blob", data, size: text.length, truncated: location.hash.includes("&bigfile") };
        }
        if (req.rev === null) {
          const text = req.path.startsWith(".git/") ? repo().gitFile(req.path) : repo().conflictText(req.path);
          if (text !== null) return { type: "blob", data: btoa(String.fromCharCode(...new TextEncoder().encode(text))), size: text.length, truncated: false };
          if (req.path.startsWith(".git/")) throw err("notFound", `cannot read file\n${req.path}: No such file or directory`);
        }
        // An image the index doesn't have (`&newimg`).
        if (req.rev === ":" && req.path === "assets/logo.png" && location.hash.includes("&newimg")) throw err("notFound", `${req.path} is not in the index`);
        // An LFS image (`&lfsimg`): the index has its object, the work tree's isn't on the server.
        if (req.path === "assets/hero.png" && location.hash.includes("lfsimg")) {
          const smudged = req.rev === ":";
          return { type: "blob", data: smudged ? PNG_BEFORE : "", size: smudged ? 1200 : 0, truncated: false, lfs: { oid: "c".repeat(64), size: smudged ? 40960 : 81920, smudged } };
        }
        // Before (any revision) and after (work tree / index) differ, so the image diff shows a change.
        const data = req.rev && req.rev !== ":" ? PNG_BEFORE : PNG_AFTER;
        return { type: "blob", data, size: Math.floor((data.length * 3) / 4), truncated: false };
      }
      case "stageLines":
        return done(repo().stageLines(req.path, req.hunk, req.lines, req.reverse, req.hunkId));
      case "discardHunk":
        return done(repo().discardHunk(req.path, req.hunk, req.lines ?? null, req.hunkId));
      case "ignore":
        return done(repo().ignore(req.pattern));
      case "commitTemplate":
        return { type: "template", text: repo().template() };
      case "cherryPick":
        return done(repo().cherryPick(req.sha));
      case "revert":
        return done(repo().revert(req.sha));
      case "reset":
        return done(repo().reset(req.target, req.mode));
      case "operation":
        return done(repo().operationAction(req.action));
      case "bisectStart":
        return done(repo().bisectStart(req.bad ?? null, req.good));
      case "bisectMark":
        return done(repo().bisectMark(req.mark, req.sha ?? null));
      case "bisectNext":
        return done(repo().bisectRetry());
      case "bisectReset":
        return done(repo().bisectReset());
      case "resolveConflict":
        return done(repo().resolveConflict(req.path, req.side));
      case "rebase":
        await stream(s, cid, ["Successfully rebased and updated refs."]);
        return done(repo().rebase(req.onto));
      case "createTag":
        return done(repo().createTag(req.name, req.target, req.message));
      case "deleteTag":
        return done(repo().deleteTag(req.name));
      case "pushTag":
        await stream(s, cid, [`To git.example.com:team/${repo().name}.git`, req.delete ? ` - [deleted]         ${req.name}` : ` * [new tag]         ${req.name} -> ${req.name}`]);
        return done(repo().pushTag(req.name, !!req.delete));
      case "addRemote":
        return done(repo().addRemote(req.name, req.url));
      case "removeRemote":
        return done(repo().removeRemote(req.name));
      case "renameRemote":
        return done(repo().renameRemote(req.from, req.to));
      case "setRemoteUrl":
        return done(repo().setRemoteUrl(req.name, req.url));
      case "setGraphOrder":
        return done(repo().setGraphOrder(req.order));
      case "setGraphFilter":
        return done(repo().setGraphFilter(req.hidden, req.solo));
      case "scanRepos": {
        if (s.local) {
          await sleep(400);
          return { type: "repos", paths: s.local.scan(req.path, req.depth) };
        }
        const root = expand(s, req.path);
        const paths = Object.keys(REPO_KINDS)
          .map((k) => (k.startsWith("/") ? k : `${s.home}/${k}`))
          .filter((p) => p === root || p.startsWith(root === "/" ? "/" : root + "/"))
          .filter((p) => p.slice(root.length).split("/").filter(Boolean).length <= req.depth);
        await sleep(400);
        return { type: "repos", paths };
      }
      case "clone": {
        // Made-up failures for the Clone dialog's hints: an address containing these words.
        if (req.url.includes("checkout-fail")) throw err("gitFailed", "Cloning into x...\nerror: invalid path nul\nfatal: unable to checkout working tree\nwarning: Clone succeeded, but checkout failed.");
        if (req.url.includes("auth-fail")) throw err("gitFailed", "git@git.example.com: Permission denied (publickey).\nfatal: Could not read from remote repository.");
        if (s.local) {
          await stream(s, cid, ["Cloning into '" + req.dir.slice(req.dir.lastIndexOf("\\") + 1) + "'...", "Receiving objects: 100% (1532/1532), 412.08 KiB | 2.10 MiB/s, done."]);
          const dir = s.local.add(req.dir, "medium");
          if (!dir) throw err("gitFailed", `fatal: destination path '${req.dir}' already exists and is not an empty directory.`);
          return { type: "done", summary: dir };
        }
        const dir = expand(s, req.dir);
        await stream(s, cid, ["Cloning into '" + dir.split("/").pop() + "'...", "remote: Enumerating objects: 1532, done.", "Receiving objects: 100% (1532/1532), 412.08 KiB | 2.10 MiB/s, done.", "Resolving deltas: 100% (812/812), done."]);
        addRepoEntry(s, dir, "medium");
        return { type: "done", summary: dir };
      }
      case "init": {
        if (s.local) {
          const dir = s.local.add(req.path, "empty");
          if (!dir) throw err("gitFailed", `already exists: ${req.path}`);
          return { type: "done", summary: dir };
        }
        const dir = expand(s, req.path);
        addRepoEntry(s, dir, "empty");
        return { type: "done", summary: dir };
      }
      case "stage":
        return done(repo().stage(req.paths));
      case "unstage":
        return done(repo().unstage(req.paths));
      case "stageHunk":
        return done(repo().stageHunk(req.path, req.hunk, req.reverse, req.hunkId));
      case "discard":
        return done(repo().discard(req.paths));
      case "commit":
        return done(repo().commit(req.message, req.amend, !!req.signOff));
      case "checkout":
        await sleep(200);
        return done(repo().checkout(req.branch));
      case "createBranch":
        return done(repo().createBranch(req.name, req.start, req.checkout));
      case "deleteBranch":
        return done(repo().deleteBranch(req.name, req.force));
      case "renameBranch":
        return done(repo().renameBranch(req.from, req.to));
      case "merge":
        await stream(s, cid, [req.mode === "squash" ? "Squash commit -- not updating HEAD" : "Merge made by the 'ort' strategy."]);
        return done(repo().merge(req.branch, req.mode));
      case "formatPatch": {
        const p = repo().formatPatch(req.shas, req.base ?? null);
        return { type: "patch", name: p.name, data: textToPatch(p.text), commits: p.commits };
      }
      case "applyPatch":
        try {
          return done(repo().applyPatch(new TextDecoder().decode(base64ToBytes(req.data)), req.mode ?? "am"));
        } catch (e) {
          // A stopped `git am` changed the index: tell the watcher's way, then fail.
          void emitLater(s, [{ type: "indexChanged" }, { type: "refsChanged", total: repo().commits.length }]);
          throw e;
        }
      case "fetch":
        // A remote that wants a password: a background fetch may not ask for it.
        if (location.hash.includes("fetch-prompt") && req.background) throw err("gitFailed", "fatal: could not read Username for 'https://git.example.com': terminal prompts disabled");
        if (location.hash.includes("fetch-error"))
          throw err("gitFailed", "git@git.example.com: Permission denied (publickey).\nfatal: Could not read from remote repository.");
        await stream(s, cid, repo().fetchLines());
        return done(repo().fetch(req.remote, !!req.prune, req.refspecs ?? []));
      case "pull":
        await stream(s, cid, [...repo().fetchLines(), "Updating 3f2a1b9..8c7d6e5"]);
        return done(repo().pull(req.mode ?? "default"));
      case "push": {
        const rp = repo();
        await stream(s, cid, ["Enumerating objects: 9, done.", "Counting objects: 100% (9/9), done.", "Writing objects: 100% (5/5), 1.02 KiB | 1.02 MiB/s, done."]);
        if (location.hash.includes("push-error") && !req.force)
          throw err("gitFailed", `To git.example.com:team/${rp.name}.git
 ! [rejected]        main -> main (non-fast-forward)
error: failed to push some refs to 'git.example.com:team/${rp.name}.git'
hint: Updates were rejected because the tip of your current branch is behind
hint: its remote counterpart. Pull first, then push again.`);
        if (location.hash.includes("push-protected"))
          throw err("gitFailed", `remote: error: GH006: Protected branch update failed for refs/heads/main.
To git.example.com:team/${rp.name}.git
 ! [remote rejected] main -> main (protected branch hook declined)
error: failed to push some refs to 'git.example.com:team/${rp.name}.git'`);
        const ev = rp.push(req.force, req.setUpstream, !!req.tags, req.branch ?? null);
        await stream(s, cid, [`To git.example.com:team/${rp.name}.git`]);
        return done(ev);
      }
      case "deleteRemoteBranch":
        await stream(s, cid, [`To git.example.com:team/${repo().name}.git`, ` - [deleted]         ${req.name}`]);
        return done(repo().deleteRemoteBranch(req.remote, req.name));
      case "stashSave":
        return done(repo().stashSave(req.message, req.includeUntracked, req.paths ?? null));
      case "stashClear":
        return done(repo().stashClear());
      case "submoduleUpdate":
        await stream(s, cid, ["Submodule path 'vendor/lib': checked out '3f2a1b9'"]);
        return done([{ type: "workTreeChanged", paths: [] }]);
      case "submoduleSync":
        return done([]);
      case "worktrees":
        return { type: "worktrees", worktrees: repo().worktrees() };
      case "worktreeAdd":
        return done(repo().worktreeAdd(req.path, req.branch, req.newBranch));
      case "worktreeRemove":
        return done(repo().worktreeRemove(req.path));
      case "worktreePrune":
        return done(repo().worktreePrune());
      case "lfsLocks":
      case "lfsLock":
      case "lfsUnlock":
        if (!repo().extras || location.hash.includes("nolfsserver")) throw err("notFound", "no LFS server for this repository");
        if (req.type === "lfsLocks") return { type: "lfsLocks", locks: repo().locks };
        return done(req.type === "lfsLock" ? repo().lfsLock(req.path) : repo().lfsUnlock(req.path, req.force));
      case "writeFile":
        return done(repo().writeFile(req.path, req.stage));
      case "flowConfig":
        return { type: "flowConfig", config: repo().flow };
      case "flowInit":
        return done(repo().flowInit(req.main, req.develop, req.prefixes));
      case "flowStart":
        return done(repo().flowStart(req.kind, req.name));
      case "flowFinish":
        return done(repo().flowFinish(req.kind, req.name));
      case "stashApply":
      case "stashPop":
      case "stashDrop": {
        const rp = repo();
        if (req.sha && rp.stashSha(req.index) !== req.sha) throw err("conflict", "stash list changed");
        if (req.type === "stashDrop") return done(rp.stashDrop(req.index));
        return done(rp.stashApply(req.index, req.type === "stashPop"));
      }
    }
  }

  function addRepoEntry(s: Session, abs: string, kind: RepoKind) {
    const key = abs.startsWith(s.home + "/") ? abs.slice(s.home.length + 1) : abs;
    if (REPO_KINDS[key]) throw err("gitFailed", `fatal: destination path '${abs}' already exists and is not an empty directory.`);
    REPO_KINDS[key] = kind;
    const parent = key.includes("/") ? key.slice(0, key.lastIndexOf("/")) : "";
    const name = key.slice(key.lastIndexOf("/") + 1);
    (TREE[parent] ??= []).push(r(name));
    TREE[key] = [d(".git"), f("README.md")];
  }

  function closeSession(s: Session, detail: string) {
    if (s.closed) return;
    s.closed = true;
    if (s.timer) clearInterval(s.timer);
    emitConn({ sessionId: s.id, state: "closed", detail });
  }

  const pick = (sessionId?: string) => (sessionId ? sessions.get(sessionId) : [...sessions.values()].filter((s) => !s.closed).pop());

  const bridge: Bridge & { controls: MockControls } = {
    kind: "mock",
    controls: {
      requests: [],
      fireChange(sessionId) {
        const s = pick(sessionId);
        if (s?.repo) emitRepo(s.id, { type: "workTreeChanged", paths: s.repo.externalChange() });
      },
      drop(sessionId) {
        const s = pick(sessionId);
        if (s) closeSession(s, "서버 연결이 끊겼습니다. 다시 연결하세요.\n\nConnection to dev.example.com closed by remote host.\nclient_loop: send disconnect: Broken pipe");
      },
      setSlow(on) {
        slow = on;
      },
      stall(on) {
        stalled = on;
        if (!on) {
          const w = stallWaiters;
          stallWaiters = [];
          w.forEach((r) => r());
        }
      },
      pushStashQuietly(sessionId) {
        pick(sessionId)?.repo?.pushStashQuietly();
      },
      addCommits(n, sessionId) {
        // No id: every open repo, since a test cannot tell which tab is the active session.
        const all = sessionId ? [sessions.get(sessionId)] : [...sessions.values()];
        for (const s of all) if (s?.repo && !s.closed) for (const e of s.repo.externalCommits(n)) emitRepo(s.id, e);
      },
    },

    async listHosts() {
      await sleep(slow ? 1200 : 60);
      if (location.hash.includes("nohosts")) return [];
      return HOSTS;
    },

    async connect(target, _mode, _viewAccount, sessionId) {
      const id = sessionId && !sessions.has(sessionId) ? sessionId : `s${++seq}`;
      const alias = target.replace(/^[^@]*@/, "").replace(/:\d+$/, "");
      const host = HOSTS.find((h) => h.alias === target || h.alias === alias);
      if (demoMode) {
        emitConn({ sessionId: id, state: "connecting", detail: null });
        await sleep(200);
        const s: Session = { id, target, home: "/home/dev", repo: null, timer: null, closed: false, nextReq: 0, cancelled: new Set() };
        sessions.set(id, s);
        emitConn({ sessionId: id, state: "ready", latencyMs: null });
        return { sessionId: id, hello: { type: "hello", serverVersion: pkg.version, protocol: 1, pid: 0, arch: "x86_64", features: mockFeatures() } };
      }
      if (target.trim() === LOCAL_TARGET) {
        // This computer: no ssh, no prompts, no upload.
        emitConn({ sessionId: id, state: "connecting", detail: null });
        await sleep(location.hash.includes("demo=connecting") ? 600000 : slow ? 1000 : 200);
        const s: Session = { id, target: LOCAL_TARGET, home: localFs.home, local: localFs, repo: null, timer: null, closed: false, nextReq: 0, cancelled: new Set() };
        sessions.set(id, s);
        emitConn({ sessionId: id, state: "ready", latencyMs: 1 });
        return { sessionId: id, hello: { type: "hello", serverVersion: pkg.version, protocol: 1, pid: 40000 + seq, arch: "x86_64", features: mockFeatures() } };
      }
      emitConn({ sessionId: id, state: "connecting", detail: host?.proxyJump ? `${host.proxyJump} 거쳐 연결하는 중` : null });
      await sleep(location.hash.includes("demo=connecting") ? 600000 : slow ? 2000 : 500);

      if (!host && !knownHosts.has(alias)) {
        const ans = await ask(
          id,
          target,
          "hostKey",
          `The authenticity of host '${alias} (192.0.2.44)' can't be established.\nED25519 key fingerprint is SHA256:Xq3c9mJ1T0pE8yqzS3d7kVbN2wH5uLfR6aYgC4oKjQs.\nThis key is not known by any other names.\nAre you sure you want to continue connecting (yes/no/[fingerprint])?`,
          false,
        );
        if (ans === null || !/^y(es)?$/i.test(ans.trim())) throw err("internal", "Host key verification failed.");
        knownHosts.add(alias);
      }
      if (host?.alias === "offline-box") {
        await sleep(900);
        throw `서버에 연결하지 못했습니다. 주소와 포트를 확인하세요.\n\nssh: connect to host ${host.hostname} port 22: Connection timed out`;
      }
      if (host?.alias === "gpu-box") {
        for (;;) {
          const ans = await ask(id, target, "otp", "Verification code:", true);
          if (ans === null) throw err("cancelled", "인증을 취소했습니다");
          if (/^\d{6}$/.test(ans.trim())) break;
        }
      }
      // Free-form targets for the other askpass kinds (known hosts, so no host-key question first):
      // key@passphrase.example.com asks for a key passphrase, dev@banner.example.com shows a login
      // banner (notice, dismissing it doesn't cancel) and then a yes/no question.
      if (alias === "passphrase.example.com") {
        for (;;) {
          const ans = await ask(id, target, "passphrase", "Enter passphrase for key '/home/dev/.ssh/id_ed25519':", true);
          if (ans === null) throw err("cancelled", "인증을 취소했습니다");
          if (ans === "correct horse") break;
        }
      }
      if (alias === "banner.example.com") {
        await ask(id, target, "notice", "Authorized use only.\nThis system is monitored.", false);
        const ans = await ask(id, target, "confirm", "Allow use of key /home/dev/.ssh/id_ed25519?\nKey fingerprint SHA256:Xq3c9mJ1T0pE8yqzS3d7kVbN2wH5uLfR6aYgC4oKjQs.", false);
        if (ans !== "yes") throw err("cancelled", "인증을 취소했습니다");
      }
      if (host?.alias === "legacy-nas") {
        // "wrong" is refused, so ssh asks again (the dialog's retry note).
        for (;;) {
          const ans = await ask(id, target, "password", `${host.user}@${host.hostname}'s password:`, true);
          if (ans === null) throw err("cancelled", "인증을 취소했습니다");
          if (ans !== "wrong") break;
        }
      }
      if (host?.alias === "build-01" && !uploaded.has(target)) {
        emitConn({ sessionId: id, state: "uploading", detail: "Linux x86_64 · ratatosk 0.1.0 (4.1MB)" });
        await sleep(location.hash.includes("demo=upload") ? 600000 : 1600);
        uploaded.add(target);
      }
      const latencyMs = host?.proxyJump ? 41 : host ? 14 : 23;
      const user = host?.user ?? (target.includes("@") ? target.split("@")[0] : "dev");
      const s: Session = { id, target, home: `/home/${user}`, repo: null, timer: null, closed: false, nextReq: 0, cancelled: new Set() };
      sessions.set(id, s);
      emitConn({ sessionId: id, state: "ready", latencyMs });
      const hello: HelloMsg = { type: "hello", serverVersion: pkg.version, protocol: 1, pid: 40000 + seq, arch: "x86_64", features: mockFeatures() };
      return { sessionId: id, hello };
    },

    async disconnect(sessionId) {
      const s = sessions.get(sessionId);
      if (s) closeSession(s, "연결을 끊었습니다");
      sessions.delete(sessionId);
    },

    async rpc(sessionId, req, clientId) {
      const s = sessions.get(sessionId);
      if (!s || s.closed) throw err("disconnected", "서버 연결이 끊겼습니다.");
      await sleep(slow ? 400 : req.type === "log" ? 25 : jitter(10, 12));
      return handle(s, req, clientId);
    },

    async cancel(sessionId, clientId) {
      sessions.get(sessionId)?.cancelled.add(clientId);
    },

    async answerPrompt(promptId, answer) {
      const res = prompts.get(promptId);
      prompts.delete(promptId);
      res?.(answer);
    },

    async platform() {
      // #mac in the URL previews the macOS chrome (traffic lights over the top-left corner).
      return location.hash.includes("mac") ? { os: "macos" as const, arch: "aarch64", titleBar: "overlay" as const, trafficLightInset: 78 } : { os: "windows" as const, arch: "x86_64", titleBar: "custom" as const, trafficLightInset: 0 };
    },

    async windowControl() {
      /* no window in the browser */
    },

    onMaximizedChange(cb) {
      cb(false);
      return () => {};
    },

    async checkUpdate() {
      await sleep(300);
      return location.hash.includes("update")
        ? { available: true, version: "0.2.0", notes: "Faster graph paging. Fixes OTP prompts on some servers." }
        : { available: false };
    },

    async installUpdate() {
      const total = 9_400_000;
      for (let d = 0; d <= total; d += 940_000) {
        await sleep(180);
        updL.forEach((l) => l({ downloaded: d, total, done: false }));
      }
      updL.forEach((l) => l({ downloaded: total, total, done: true }));
      location.reload();
    },

    onUpdateProgress: (cb) => (updL.add(cb), () => updL.delete(cb)),

    async openInVscode(target, path) {
      console.info(target === LOCAL_TARGET ? "mock: code " + path : "mock: code --remote ssh-remote+" + target + " " + path);
    },

    async setZoom(scale: number) {
      // Browser preview: CSS zoom stands in for the webview zoom.
      document.documentElement.style.setProperty("zoom", String(scale));
    },
    async setLanguage() {
      /* the mock answers in Korean */
    },

    async diagnostics() {
      return `ratatosk app (mock bridge)
user agent: ${navigator.userAgent}
sessions: ${sessions.size}`;
    },

    onRepoEvent: (cb) => (repoL.add(cb), () => repoL.delete(cb)),
    onProgress: (cb) => (progL.add(cb), () => progL.delete(cb)),
    onPrompt: (cb) => (promptL.add(cb), () => promptL.delete(cb)),
    onPromptClosed: (cb) => (closedL.add(cb), () => closedL.delete(cb)),
    onConnection: (cb) => (connL.add(cb), () => connL.delete(cb)),
    ...terminals,
    onTerminal: (cb) => (termL.add(cb), () => termL.delete(cb)),
  };
  if (!demoMode) (window as unknown as { __ratatoskMock?: MockControls }).__ratatoskMock = bridge.controls;
  return bridge;
}
