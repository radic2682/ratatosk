// In-memory fake repository for the mock bridge. Mutations change state and
// return the events the real server's watcher would send.
import type { FlowConfig, FlowKind, FlowPrefixes, GraphOrder, PlanCommit, PlanLine, RebaseStep, UndoEntry, UndoKind, Worktree } from "../../protocol";
import type {
  Branch,
  ChangeKind,
  CommitDetail,
  DiffTarget,
  DiffLine,
  Event,
  FileChange,
  FileDiff,
  GraphRow,
  BlameLine,
  ConflictSide,
  HistoryEntry,
  ReflogEntry,
  Hunk,
  OperationAction,
  PullMode,
  MergeMode,
  PatchMode,
  ResetMode,
  RefLabel,
  Refs,
  RepoInfo,
  RpcError,
  Status,
  Submodule,
  SubmoduleStatus,
  LfsLockInfo,
} from "../../protocol";
import type { CodeHit } from "../../protocol";
import type { BisectMarkKind, BisectState } from "../../protocol";
import { AUTHORS, commitMessage, countHunks, demoText, FEATURE_NAMES, hashStr, hunkIdOf, makeHunks, PATHS, rng, withId, type Rng } from "./data";
import { compactDowns, dateOrder, layoutRows, mockAuthorTime, type MockCommit } from "./lanes";

interface Snap {
  headBranch: string | null;
  headSha: string | null;
  branches: Map<string, string>;
  tags: Map<string, string>;
  commits: MockCommit[];
}
interface UndoRec {
  id: number;
  kind: UndoKind;
  detail: string | null;
  time: number;
  before: Snap;
  after: Snap;
}

interface Part {
  hunk: Hunk | null; // null = binary change
  staged: boolean;
}
interface WFile {
  path: string;
  oldPath: string | null;
  /** Kind as seen in the work tree. */
  kind: ChangeKind;
  parts: Part[];
  truncated?: boolean;
  /** Tracked by Git LFS / a submodule entry (the "#demo=extras" repo). */
  lfs?: boolean;
  submodule?: SubmoduleStatus;
}
interface MockStash {
  message: string;
  sha: string;
  files: WFile[];
}

export type RepoKind = "big" | "medium" | "merge" | "detached" | "empty" | "wide";

export const LONG_BRANCH = "feature/very-long-branch-name-to-check-how-sidebar-rows-and-chips-truncate";
const LONG_PATH =
  "src/components/settings/advanced/experimental/connection/timeouts/ConnectionTimeoutSettingsPanel.tsx";

function fail(code: RpcError["code"], message: string): never {
  throw { code, message } satisfies RpcError;
}

type Move = Pick<ReflogEntry, "sha" | "action" | "message" | "date">;

export class MockRepo {
  name: string;
  root: string;
  commits: MockCommit[] = [];
  bySha = new Map<string, MockCommit>();
  branches = new Map<string, string>();
  upstream = new Map<string, string>();
  remote = new Map<string, string>(); // "origin/main" -> sha
  tags = new Map<string, string>();
  headBranch: string | null = "main";
  headSha: string | null = null;
  stashes: MockStash[] = [];
  files: WFile[] = [];
  operation: string | null = null;
  mergeHead: string | null = null;
  /** `.git/SQUASH_MSG`: a squash merge waiting for its commit. */
  squashMsg: string | null = null;
  /** What the in-progress operation applies (cherry-pick / revert). */
  opSubject: { summary: string; parent: string } | null = null;
  remoteUrls = new Map<string, string | null>();
  remoteTags = new Set<string>();
  hidden: string[] = [];
  solo: string[] = [];
  order: GraphOrder = "topo";
  watchMode = "inotify";
  private rows: GraphRow[] | null = null;
  /** Commits no ref holds any more: the reflog still names them. */
  private lost = new Map<string, MockCommit>();
  /** The reflog of HEAD without `selector` and `reachable`; made on first use. */
  private moves: Move[] | null = null;
  private r: Rng;
  private clock: number;
  private fetchedOnce = false;
  private changeSeq = 0;

  constructor(root: string, kind: RepoKind) {
    this.root = root;
    this.name = root.split(/[\\/]/).filter(Boolean).pop() ?? root;
    // The demo repo's history comes from a seeded generator, and the tests pin what it makes.
    // It was seeded from the folder name the demo had before the app was renamed, so keep that seed.
    this.r = rng(hashStr(root === "/home/dev/projects/ratatosk" ? "/home/dev/projects/strata" : root));
    this.clock = Math.floor(Date.now() / 1000) - 60;
    this.remoteUrls.set("origin", `git@git.example.com:team/${root.split(/[\\/]/).filter(Boolean).pop()}.git`);
    switch (kind) {
      case "big":
        this.generate(5000, "feature/graph-canvas");
        this.seedWorkTree(true);
        if (typeof location !== "undefined" && location.hash.includes("demo=extras")) this.seedExtras();
        break;
      case "wide":
        this.generate(900, null, 18);
        this.seedWorkTree(false);
        break;
      case "medium":
        this.generate(1200, null);
        this.seedWorkTree(false);
        break;
      case "merge":
        this.generate(320, null);
        this.seedMerge();
        break;
      case "detached":
        this.generate(160, null);
        this.headBranch = null;
        this.headSha = this.commits[Math.min(12, this.commits.length - 1)].sha;
        this.watchMode = "poll";
        break;
      case "empty":
        this.headBranch = "main";
        this.headSha = null;
        this.files = [
          { path: "README.md", oldPath: null, kind: "untracked", parts: [{ hunk: makeHunks("README.md", 7, 1, { onlyAdd: true, size: 6 })[0], staged: false }] },
        ];
        break;
    }
  }

  // ───────────── generation ─────────────

  private mk(parents: string[], summary?: string): string {
    const msg = commitMessage(this.r);
    const a = this.r.pick(AUTHORS);
    const c: MockCommit = {
      sha: this.r.sha(),
      parents,
      summary: summary ?? msg.summary,
      body: summary ? "" : msg.body,
      author: a.name,
      email: a.email,
      time: 0,
    };
    this.bySha.set(c.sha, c);
    this.commits.push(c); // oldest first while generating
    return c.sha;
  }

  private generate(n: number, headFeature: string | null, maxActive = 3) {
    const r = this.r;
    let mainTip = this.mk([], "Initial commit");
    type F = { name: string; tip: string; count: number };
    const active: F[] = [];
    const used = new Set<string>();
    let mainCount = 0;
    let tagN = 0;
    const reserve = headFeature ? 11 : 3;
    while (this.commits.length < n - reserve) {
      if (active.length < maxActive && r.chance(maxActive > 3 ? 0.2 : 0.06)) {
        let name: string = r.pick(FEATURE_NAMES);
        let k = 2;
        while (used.has(name)) name = `${r.pick(FEATURE_NAMES)}-${k++}`;
        used.add(name);
        active.push({ name, tip: mainTip, count: 0 });
      } else if (active.some((f) => f.count >= 2) && r.chance(maxActive > 3 ? 0.05 : 0.12)) {
        const ready = active.filter((f) => f.count >= 2);
        const f = r.pick(ready);
        mainTip = this.mk([mainTip, f.tip], `Merge branch '${f.name}'`);
        active.splice(active.indexOf(f), 1);
      } else if (active.length && r.chance(0.45)) {
        const f = r.pick(active);
        f.tip = this.mk([f.tip]);
        f.count++;
      } else {
        mainTip = this.mk([mainTip]);
        if (++mainCount % 380 === 0) this.tags.set(`v0.${Math.floor(tagN / 10)}.${tagN++ % 10}`, mainTip);
      }
    }
    // Leftover features become unmerged local branches.
    for (const f of active) if (f.count > 0) this.branches.set(f.name, f.tip);
    const firstFeature = active.find((f) => f.count > 0);
    if (firstFeature) {
      this.remote.set(`origin/${firstFeature.name}`, firstFeature.tip);
      this.upstream.set(firstFeature.name, `origin/${firstFeature.name}`);
    }
    if (headFeature) {
      let t = mainTip;
      for (let i = 0; i < 2; i++) t = this.mk([t]);
      this.branches.set(LONG_BRANCH, t);
    }
    // main: ahead 1, behind 2 of origin/main.
    const base = mainTip;
    mainTip = this.mk([base]);
    let o = this.mk([base], "Update CI matrix");
    o = this.mk([o], "Fix flaky watcher test on slow disks");
    this.branches.set("main", mainTip);
    this.remote.set("origin/main", o);
    this.upstream.set("main", "origin/main");
    const tagged = [...this.tags.values()];
    if (tagged.length) this.remote.set("origin/release/0.1", tagged[tagged.length - 1]);

    if (headFeature) {
      let t = mainTip;
      const chain: string[] = [];
      for (let i = 0; i < 6; i++) {
        t = this.mk([t]);
        chain.push(t);
      }
      this.branches.set(headFeature, t);
      this.remote.set(`origin/${headFeature}`, chain[chain.length - 4]);
      this.upstream.set(headFeature, `origin/${headFeature}`);
      this.headBranch = headFeature;
    } else {
      this.headBranch = "main";
    }
    this.headSha = this.branches.get(this.headBranch!)!;

    // Times: oldest first, steps of 20 min to 9 h, ending a few minutes ago.
    let t = this.clock - 4 * 60;
    for (let i = this.commits.length - 1; i >= 0; i--) {
      this.commits[i].time = t;
      t -= r.int(20 * 60, 9 * 3600);
    }
    this.commits.reverse(); // newest first

    this.stashes = [
      { message: demoText("WIP on main: 실험용 레인 간격"), sha: r.sha(), files: [this.modified("src/graph/lanes.ts", 2)] },
      { message: demoText("On fix/ssh-otp: 작업 중"), sha: r.sha(), files: [this.modified("app/src-tauri/src/ssh.rs", 1)] },
    ];
  }

  private modified(path: string, hunks: number, kind: ChangeKind = "modified"): WFile {
    const seed = hashStr(path) + this.changeSeq++;
    const opts = kind === "deleted" ? { onlyRemove: true, size: 14 } : kind === "untracked" || kind === "added" ? { onlyAdd: true, size: 9 } : undefined;
    return { path, oldPath: null, kind, parts: makeHunks(path, seed, hunks, opts).map((hunk) => ({ hunk, staged: false })) };
  }

  private seedWorkTree(rich: boolean) {
    const lanes = this.modified("src/graph/lanes.ts", 3);
    lanes.parts[2].staged = true;
    const added = this.modified("src/graph/virtual-scroll.ts", 1, "untracked");
    added.parts.forEach((p) => (p.staged = true));
    this.files = [lanes, this.modified("src/graph/canvas.ts", 2), this.modified("src/graph/svg-renderer.ts", 1, "deleted"), added];
    if (rich) {
      this.files.push({ path: "assets/logo.png", oldPath: null, kind: "modified", parts: [{ hunk: null, staged: false }] });
      const huge = this.modified("data/fixtures/huge-log.json", 1);
      huge.parts = makeHunks("huge.json", 99, 1, { size: 400 }).map((hunk) => ({ hunk, staged: false }));
      huge.truncated = true;
      this.files.push(huge);
      this.files.push(this.modified(LONG_PATH, 1, "untracked"));
      // Opt-in states for the browser tests: `#demo=main&lfsimg` / `&rename`.
      if (hashHas("lfsimg")) this.seedLfsImage();
      if (hashHas("rename")) this.seedRename();
      if (hashHas("worddiff")) this.seedWordDiff();
      if (hashHas("binfile")) this.files.push({ path: "assets/data.bin", oldPath: null, kind: "modified", parts: [{ hunk: null, staged: false }] });
    }
  }

  /** An LFS-tracked image: the diff is of pointer text, the new blob's object isn't on the server. */
  private seedLfsImage() {
    const lines: DiffLine[] = [
      { kind: "context", oldNo: 1, newNo: 1, text: "version https://git-lfs.github.com/spec/v1" },
      { kind: "context", oldNo: 2, newNo: 2, text: `oid sha256:${"c".repeat(64)}` },
      { kind: "remove", oldNo: 3, newNo: null, text: "size 40960" },
      { kind: "add", oldNo: null, newNo: 3, text: "size 81920" },
    ];
    const hunk = withId({ header: "@@ -1,3 +1,3 @@", oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines });
    this.files.push({ path: "assets/hero.png", oldPath: null, kind: "modified", lfs: true, parts: [{ hunk, staged: false }] });
  }

  /** One changed line whose old and new text differ by a single word (intra-line marks). */
  private seedWordDiff() {
    const lines: DiffLine[] = [
      { kind: "context", oldNo: 4, newNo: 4, text: "let lane = 0;" },
      { kind: "remove", oldNo: 5, newNo: null, text: "const lane = free.pop() ?? next++;" },
      { kind: "add", oldNo: null, newNo: 5, text: "const lane = free.shift() ?? next++;" },
      { kind: "context", oldNo: 6, newNo: 6, text: "lanes.set(sha, { lane, color });" },
    ];
    const hunk = withId({ header: "@@ -4,3 +4,3 @@", oldStart: 4, oldLines: 3, newStart: 4, newLines: 3, lines });
    this.files.push({ path: "src/graph/colors.ts", oldPath: null, kind: "modified", parts: [{ hunk, staged: false }] });
  }

  private seedRename() {
    const f = this.modified("src/graph/draw.ts", 1);
    f.kind = "renamed";
    f.oldPath = "src/graph/render.ts";
    f.parts.forEach((p) => (p.staged = true));
    this.files.push(f);
  }

  private seedMerge() {
    const tip = this.branches.get("main")!;
    const other = [...this.branches.entries()].find(([n]) => n !== "main");
    let mergeFrom = other?.[1];
    if (!mergeFrom) {
      const c = this.commits.find((c) => c.sha !== tip && c.parents.length === 1);
      mergeFrom = c?.sha ?? tip;
    }
    this.operation = "merge";
    this.mergeHead = mergeFrom;
    const conflict: WFile = this.modified("src/boot.c", 2);
    conflict.kind = "conflicted";
    const ok = this.modified("drivers/uart.c", 1);
    ok.parts.forEach((p) => (p.staged = true));
    this.files = [conflict, ok, this.modified("Makefile", 1)];
  }

  // ───────────── reads ─────────────

  // ───────────── v0.2: worktrees, merge editor, gitflow ─────────────

  extraWorktrees: { path: string; branch: string; prunable?: boolean }[] = [{ path: "/home/dev/projects/ratatosk-hotfix", branch: "hotfix/1.2.1" }];
  flow: FlowConfig | null = null;

  /** "#demo=extras": the big repo also has submodules, LFS files with locks and a prunable worktree. */
  extras = false;
  submodules: Submodule[] = [];
  locks: LfsLockInfo[] = [];

  private seedExtras() {
    this.extras = true;
    this.submodules = [
      { path: "vendor/lib", name: "lib", url: "https://user:secret@git.example.com/team/lib.git", recordedSha: "3f2a1b9c0d", headSha: "3f2a1b9c0d", status: "clean" },
      { path: "vendor/ui-kit", name: "ui-kit", url: "git@git.example.com:team/ui-kit.git", recordedSha: "8c7d6e5f4a", headSha: null, status: "uninitialized" },
      { path: "vendor/codec", name: "codec", url: "git@git.example.com:team/codec.git", recordedSha: "1a2b3c4d5e", headSha: "9f8e7d6c5b", status: "outOfDate" },
    ];
    const ptr = (before: number, after: number) => ({
      hunk: withId({
        header: "@@ -1,3 +1,3 @@",
        oldStart: 1,
        oldLines: 3,
        newStart: 1,
        newLines: 3,
        lines: [
          { kind: "context" as const, oldNo: 1, newNo: 1, text: "version https://git-lfs.github.com/spec/v1" },
          { kind: "context" as const, oldNo: 2, newNo: 2, text: "oid sha256:4d7a214614ab2935c943f9e0ff69d22eadbb8f32b1258daaa5e2ca24d17e2393" },
          { kind: "remove" as const, oldNo: 3, newNo: null, text: `size ${before}` },
          { kind: "add" as const, oldNo: null, newNo: 3, text: `size ${after}` },
        ],
      }),
      staged: false,
    });
    this.files.push(
      { path: "design/mockup.psd", oldPath: null, kind: "modified", lfs: true, parts: [ptr(1048576, 2097152)] },
      { path: "design/other-people.psd", oldPath: null, kind: "modified", lfs: true, parts: [ptr(2048, 4096)] },
      { path: "vendor/codec", oldPath: null, kind: "modified", submodule: "outOfDate", parts: [{ hunk: null, staged: false }] },
    );
    this.locks = [{ id: "7", path: "design/other-people.psd", owner: "mina", lockedAt: "2026-11-14T09:00:00Z", ours: false }];
    this.extraWorktrees.push({ path: "/home/dev/projects/ratatosk-gone", branch: "spike/old", prunable: true });
  }

  lfsLock(path: string): Event[] {
    if (this.locks.some((l) => l.path === path)) fail("conflict", `${path} is already locked`);
    this.locks.push({ id: String(10 + this.locks.length), path, owner: "dev", lockedAt: "2026-11-15T01:00:00Z", ours: true });
    return [{ type: "workTreeChanged", paths: [path] }];
  }

  lfsUnlock(path: string, force: boolean): Event[] {
    // Like git lfs: a file with uncommitted changes unlocks only with --force.
    if (!force && this.files.some((f) => f.path === path)) fail("gitFailed", "Cannot unlock file with uncommitted changes");
    this.locks = this.locks.filter((l) => l.path !== path);
    return [{ type: "workTreeChanged", paths: [path] }];
  }

  worktreePrune(): Event[] {
    this.extraWorktrees = this.extraWorktrees.filter((w) => !w.prunable);
    this.rows = null;
    return [{ type: "refsChanged", total: this.commits.length }];
  }

  worktrees(): Worktree[] {
    return [
      { path: this.root, branch: this.headBranch, head: this.headSha, locked: false, prunable: false, isMain: true, isCurrent: true },
      ...this.extraWorktrees.map((w) => ({ path: w.path, branch: w.branch, head: this.headSha, locked: false, prunable: !!w.prunable, isMain: false, isCurrent: false })),
    ];
  }

  worktreeAdd(path: string, branch: string | null, newBranch: boolean): Event[] {
    const abs = path.startsWith("/") ? path : `${this.root}/${path}`;
    const b = branch ?? abs.split("/").pop()!;
    if (newBranch && this.headSha) this.branches.set(b, this.headSha);
    this.extraWorktrees.push({ path: abs, branch: b });
    this.rows = null;
    return [{ type: "refsChanged", total: this.commits.length }];
  }

  worktreeRemove(path: string): Event[] {
    this.extraWorktrees = this.extraWorktrees.filter((w) => w.path !== path);
    return [{ type: "refsChanged", total: this.commits.length }];
  }

  /** Index stages of a conflicted file for the merge editor (made-up C source with two conflicts). */
  conflictStage(path: string, rev: ":1" | ":2" | ":3"): string | null {
    if (!this.files.some((f) => f.path === path && f.kind === "conflicted")) return null;
    const head = ["#include <stdint.h>", '#include "uart.h"', "", "/* Board bring-up: clocks, then the console. */", "int boot(void)", "{"];
    const tail = ["", "    console_init();", "    return 0;", "}", ""];
    const mid: Record<string, string[]> = {
      ":1": ["    clock_init(48000000);", "    uart_init(UART0, 9600);"],
      ":2": ["    clock_init(64000000);", "    uart_init(UART0, 115200);", "    uart_set_fifo(UART0, true);"],
      ":3": ["    clock_init(48000000);", "    pll_lock_wait();", "    uart_init(UART1, 9600);"],
    };
    const note: Record<string, string> = { ":1": "    /* TODO: watchdog */", ":2": "    watchdog_start(2000);", ":3": "    watchdog_disable();" };
    return [...head, ...mid[rev], "", note[rev], ...tail].join("\n");
  }

  /** The conflicted file as git left it in the work tree; null when it isn't in conflict. */
  conflictText(path: string): string | null {
    const ours = this.conflictStage(path, ":2");
    const theirs = this.conflictStage(path, ":3");
    return ours === null || theirs === null ? null : `<<<<<<< HEAD\n${ours}=======\n${theirs}>>>>>>> ${this.mergeHead?.slice(0, 7) ?? "theirs"}\n`;
  }

  /** `&rebasing`: turns the seeded merge into a rebase of the other branch onto main. */
  asRebase() {
    if (this.operation !== "merge") return;
    this.operation = "rebase";
    this.headBranch = null;
  }

  // ───────────── bisect ─────────────

  bisect: { bad: string | null; good: string[]; skipped: string[]; original: string; originalSha: string; firstBad: string | null; suspects: string[] } | null = null;

  /** Commits still possible: reachable from `bad`, not from any good one. Oldest first. */
  private candidates(): MockCommit[] {
    const b = this.bisect!;
    if (!b.bad || !b.good.length) return [];
    const fine = new Set<string>();
    for (const g of b.good) for (const x of this.reach(g)) fine.add(x);
    return [...this.reach(b.bad)].filter((x) => !fine.has(x)).map((x) => this.bySha.get(x)!).sort((x, y) => x.time - y.time);
  }

  /** Checks out the next commit to test, or notes the verdict. */
  private bisectNext(): Event[] {
    const b = this.bisect!;
    const all = this.candidates();
    b.firstBad = null;
    b.suspects = [];
    if (all.length === 1) b.firstBad = b.bad;
    else if (all.length) {
      const open = all.filter((c) => c.sha !== b.bad && !b.skipped.includes(c.sha));
      if (!open.length) b.suspects = all.map((c) => c.sha);
      else {
        this.headBranch = null;
        this.headSha = open[open.length >> 1].sha;
      }
    }
    this.dirty();
    return [{ type: "indexChanged" }, { type: "refsChanged", total: this.commits.length }];
  }

  private bisectClean() {
    if (this.files.some((f) => f.kind !== "untracked")) fail("badRequest", "uncommitted changes: commit or stash them before bisecting");
  }

  private bisectOrder(bad: string | null, good: string[]) {
    if (bad && good.some((g) => this.reach(g).has(bad))) fail("badRequest", "the good commit must be older than the bad commit");
  }

  bisectStart(bad: string | null, good: string[]): Event[] {
    if (this.operation) fail("conflict", `finish the ${this.operation} in progress first`);
    const at = (rev: string) => (rev === "HEAD" ? this.headSha! : (this.branches.get(rev) ?? rev));
    const b = bad ? at(bad) : null;
    const g = good.map(at);
    this.bisectOrder(b, g);
    this.bisectClean();
    this.bisect = { bad: b, good: g, skipped: [], original: this.headBranch ?? this.headSha!, originalSha: this.headSha!, firstBad: null, suspects: [] };
    this.operation = "bisect";
    return this.bisectNext();
  }

  bisectMark(mark: BisectMarkKind, sha: string | null): Event[] {
    const b = this.bisect;
    if (!b) fail("badRequest", "no bisect in progress");
    const at = sha ?? this.headSha!;
    if (mark === "good") this.bisectOrder(b.bad, [at]);
    if (mark === "bad") this.bisectOrder(at, b.good);
    if (!b.bad || !b.good.length) this.bisectClean();
    b.good = b.good.filter((x) => x !== at);
    b.skipped = b.skipped.filter((x) => x !== at);
    if (mark === "good") b.good.push(at);
    else if (mark === "skip") b.skipped.push(at);
    else b.bad = at;
    return this.bisectCheckout();
  }

  /** Tries left that fail with `&bisectblock`: the mark's checkout, then one retry. */
  private blocks = 2;

  private bisectCheckout(): Event[] {
    if (typeof location !== "undefined" && location.hash.includes("&bisectblock") && this.blocks > 0) {
      this.blocks--;
      this.dirty();
      fail("gitFailed", "git bisect failed\nerror: The following untracked working tree files would be overwritten by checkout:\n\tsrc/graph/layout.cache\n\tnotes.txt\nPlease move or remove them before you switch branches.\nAborting");
    }
    return this.bisectNext();
  }

  bisectRetry(): Event[] {
    if (!this.bisect) fail("badRequest", "no bisect in progress");
    return this.bisectCheckout();
  }

  bisectReset(): Event[] {
    const b = this.bisect;
    if (!b) fail("badRequest", "no bisect in progress");
    this.headBranch = this.branches.has(b.original) ? b.original : null;
    this.headSha = this.headBranch ? this.branches.get(this.headBranch)! : b.originalSha;
    this.bisect = null;
    this.operation = null;
    this.dirty();
    return [{ type: "indexChanged" }, { type: "refsChanged", total: this.commits.length }];
  }

  private bisectState(): BisectState | null {
    const b = this.bisect;
    if (!b) return null;
    const all = b.firstBad || b.suspects.length ? 0 : this.candidates().length;
    // git's estimate_bisect_steps
    const n = all > 2 ? Math.floor(Math.log2(all)) : 0;
    const steps = all > 2 ? (2 ** n < 3 * (all - 2 ** n) ? n : n - 1) : 0;
    return {
      bad: b.bad,
      good: [...b.good],
      skipped: [...b.skipped],
      current: this.headSha,
      remaining: all ? Math.max(0, Math.ceil(all / 2) - 1) : null,
      steps: all ? steps : null,
      firstBad: b.firstBad,
      suspects: [...b.suspects],
      original: b.original,
      candidates: all && all <= 2000 ? this.candidates().map((c) => c.sha) : null,
    };
  }

  /** `#demo=bisect` / `bisect-done`: a clean tree with a bisect under way (or finished). */
  seedBisect(done: boolean) {
    this.files = [];
    let good = this.headSha!;
    for (let i = 0; i < 12; i++) good = this.bySha.get(good)?.parents[0] ?? good;
    this.bisectStart(this.headSha!, [good]);
    // the bug arrived with the commit a few steps above the good one
    const candidates = this.candidates();
    const culprit = candidates[Math.floor(candidates.length / 3)];
    const has = () => this.reach(this.headSha!).has(culprit.sha);
    this.blocks = 0; // the seed's own marks go through
    if (done) for (let i = 0; i < 20 && !this.bisect!.firstBad; i++) this.bisectMark(has() ? "bad" : "good", null);
    else {
      this.bisectMark("bad", null);
      this.bisectMark("skip", null);
    }
    this.blocks = 2;
  }

  /** Files git keeps in .git during an operation; null when missing. */
  gitFile(path: string): string | null {
    const f = path.slice(".git/".length);
    if (f === "MERGE_MSG") return this.mergeMessage();
    if (f === "SQUASH_MSG") return this.squashMsg;
    const heads: Record<string, string> = { merge: "MERGE_HEAD", "cherry-pick": "CHERRY_PICK_HEAD", rebase: "REBASE_HEAD" };
    if (this.operation && f === heads[this.operation]) return this.mergeHead && `${this.mergeHead}\n`;
    if (this.operation !== "rebase") return null;
    if (f === "rebase-merge/onto") return `${this.headSha}\n`;
    if (f === "rebase-merge/head-name") return `refs/heads/${[...this.branches.entries()].find(([, sha]) => sha === this.mergeHead)?.[0] ?? "feature"}\n`;
    return null;
  }

  /** Merge editor save: the conflicted file is resolved and staged. */
  writeFile(path: string, stage: boolean): Event[] {
    const f = this.files.find((x) => x.path === path);
    if (f && f.kind === "conflicted") f.kind = "modified";
    if (f && stage) f.parts.forEach((p) => (p.staged = true));
    return [{ type: "indexChanged" }, { type: "workTreeChanged", paths: [path] }];
  }

  flowInit(main: string, develop: string, prefixes: FlowPrefixes): Event[] {
    this.flow = { main, develop, prefixes, source: "ratatosk" };
    if (!this.branches.has(develop) && this.branches.get(main)) this.branches.set(develop, this.branches.get(main)!);
    this.rows = null;
    return [{ type: "refsChanged", total: this.commits.length }];
  }

  flowStart(kind: FlowKind, name: string): Event[] {
    const f = this.flow;
    if (!f) fail("badRequest", "gitflow is not set up");
    return this.createBranch(`${f!.prefixes[kind]}${name}`, kind === "hotfix" ? f!.main : f!.develop, true);
  }

  flowFinish(kind: FlowKind, name: string): Event[] {
    const f = this.flow;
    if (!f) fail("badRequest", "gitflow is not set up");
    const branch = `${f!.prefixes[kind]}${name}`;
    this.checkout(f!.develop);
    this.branches.delete(branch);
    this.rows = null;
    return [{ type: "refsChanged", total: this.commits.length }];
  }

  /** What git leaves in .git/MERGE_MSG during a merge, cherry-pick or revert; null when idle. */
  mergeMessage(): string | null {
    if (!this.operation) return null;
    const from = this.mergeHead ? [...this.branches.entries()].find(([, sha]) => sha === this.mergeHead)?.[0] : undefined;
    const subject = this.operation === "merge" ? `Merge branch '${from ?? "feature"}'` : `Apply ${this.mergeHead?.slice(0, 7) ?? "change"}`;
    return `${subject}\n\n# Conflicts:\n#\tsrc/boot.c\n`;
  }

  private graph(): GraphRow[] {
    if (!this.rows) {
      const labels = new Map<string, { name: string; kind: RefLabel["kind"] }[]>();
      const add = (sha: string, name: string, kind: RefLabel["kind"]) => {
        const l = labels.get(sha) ?? [];
        l.push({ name, kind });
        labels.set(sha, l);
      };
      for (const [name, sha] of this.branches) add(sha, name, name === this.headBranch ? "head" : "local");
      for (const [name, sha] of this.remote) add(sha, name, "remote");
      for (const [name, sha] of this.tags) add(sha, name, "tag");
      const order = { head: 0, local: 1, remote: 2, tag: 3 };
      // Server rule: lines are seeded by branch name; origin/x and x share one, local names win.
      const seedName = new Map<string, string>();
      for (const [name, sha] of this.remote) {
        const short = name.replace(/^[^/]+\//, "");
        if (short !== "HEAD") seedName.set(sha, short);
      }
      for (const [name, sha] of this.branches) seedName.set(sha, name);
      this.rows = layoutRows(
        this.orderedCommits(),
        (sha, color) => (labels.get(sha) ?? []).sort((a, b) => order[a.kind] - order[b.kind]).map((l) => ({ ...l, color })),
        (sha) => seedName.get(sha) ?? null,
      );
    }
    return this.rows;
  }

/** Visible commits in the session's graph order. */
  private orderedCommits(): MockCommit[] {
    const c = this.visibleCommits();
    if (this.order === "topo") return c;
    return dateOrder(c, this.order === "commitDate" ? (x) => x.time : mockAuthorTime);
  }

  /** Commits reachable from the refs the hide/solo filter leaves visible. */
  private visibleCommits(): MockCommit[] {
    if (!this.hidden.length && !this.solo.length) return this.commits;
    const all: [string, string][] = [...this.branches, ...this.remote];
    const keep = all.filter(([n]) => (this.solo.length ? this.solo.includes(n) : !this.hidden.includes(n)));
    const seen = new Set<string>();
    for (const [, sha] of keep) for (const x of this.reach(sha)) seen.add(x);
    if (this.headSha) for (const x of this.reach(this.headSha)) seen.add(x);
    return this.commits.filter((c) => seen.has(c.sha));
  }

  /** Drops commits no ref, stash or HEAD can reach (after reset / amend / rebase). */
  private prune() {
    const roots = [...this.branches.values(), ...this.remote.values(), ...this.tags.values()];
    if (this.headSha) roots.push(this.headSha);
    const seen = new Set<string>();
    for (const r of roots) for (const x of this.reach(r)) seen.add(x);
    this.commits = this.commits.filter((c) => seen.has(c.sha));
    for (const k of [...this.bySha.keys()])
      if (!seen.has(k)) {
        this.lost.set(k, this.bySha.get(k)!);
        this.bySha.delete(k);
      }
  }

  private dirty() {
    this.rows = null;
  }

  info(): RepoInfo {
    return {
      root: this.root,
      name: this.name,
      headBranch: this.headBranch,
      headSha: this.headSha,
      commitCount: this.graph().length,
      fileCount: this.commits.length ? 1834 : 0,
      watchMode: this.watchMode,
      bare: this.root.endsWith(".git"),
      order: this.order,
      ...(this.extras ? { submodules: this.submodules, lfs: { installed: true, trackedPatterns: ["*.psd", "assets/*.bin"] } } : {}),
    };
  }

  /** With `compact`, answers like the real server's compact encoding (laneColors + bends). */
  log(offset: number, limit: number, compact = false): { total: number; offset: number; rows: GraphRow[]; laneColors?: (number | null)[] } {
    const all = this.graph();
    const rows = all.slice(offset, offset + limit);
    if (!compact) return { total: all.length, offset, rows };
    const laneColors: (number | null)[] = [];
    const above = offset > 0 ? all[offset - 1] : undefined;
    if (above) {
      for (const s of above.down) if (s.from !== s.to) laneColors[s.to] = s.color;
      for (const s of above.down) if (s.from === s.to) laneColors[s.to] = s.color;
      for (let i = 0; i < laneColors.length; i++) if (laneColors[i] === undefined) laneColors[i] = null;
    }
    const packed = compactDowns(laneColors, rows.map((r) => r.lane), rows.map((r) => r.down));
    if (!packed) return { total: all.length, offset, rows };
    return { total: all.length, offset, laneColors, rows: rows.map((r, i) => ({ ...r, down: packed[i].down, ...(packed[i].bends.length ? { bends: packed[i].bends } : {}) })) };
  }

  findCommit(sha: string): number | null {
    const i = this.graph().findIndex((r) => r.sha.startsWith(sha));
    return i >= 0 ? i : null;
  }

  search(query: string, limit: number): number[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const out: number[] = [];
    const rows = this.graph();
    for (let i = 0; i < rows.length && out.length < limit; i++) {
      const r = rows[i];
      if (r.sha.startsWith(q) || r.summary.toLowerCase().includes(q) || r.author.toLowerCase().includes(q) || r.email.includes(q)) out.push(i);
    }
    return out;
  }

  /** Made up: every fifth commit "touches" any text, none for text with "없는". */
  searchCode(query: string, limit: number, allRefs = false): CodeHit[] {
    if (query.includes("없는")) return [];
    const shown = this.graph();
    // `allRefs`: a couple of commits only hidden branches hold come first.
    const inGraph = new Set(shown.map((r) => r.sha));
    const hidden = allRefs ? this.commits.filter((c) => !inGraph.has(c.sha) && c.parents.length < 2).slice(0, 2) : [];
    return [...hidden, ...shown.filter((r, i) => i % 5 === 1 && r.parents.length < 2)]
      .slice(0, limit)
      .map((r) => ({ sha: r.sha, summary: r.summary, author: r.author, time: r.time }));
  }

  private reach(sha: string): Set<string> {
    const seen = new Set<string>();
    const stack = [sha];
    while (stack.length) {
      const s = stack.pop()!;
      if (seen.has(s)) continue;
      seen.add(s);
      const c = this.bySha.get(s);
      if (c) stack.push(...c.parents);
    }
    return seen;
  }

  private aheadBehind(a: string, b: string) {
    const ra = this.reach(a);
    const rb = this.reach(b);
    let ahead = 0;
    let behind = 0;
    for (const s of ra) if (!rb.has(s)) ahead++;
    for (const s of rb) if (!ra.has(s)) behind++;
    return { ahead, behind };
  }

  refs(): Refs {
    const rows = this.graph();
    const colorOf = new Map(rows.map((r) => [r.sha, r.color]));
    const mkBranch = (name: string, sha: string, local: boolean): Branch => {
      const up = local ? this.upstream.get(name) ?? null : null;
      const upSha = up ? this.remote.get(up) : undefined;
      const ab = upSha ? this.aheadBehind(sha, upSha) : { ahead: 0, behind: 0 };
      return { name, sha, isHead: local && name === this.headBranch, upstream: up, ...ab, color: colorOf.get(sha) ?? 0 };
    };
    const local = [...this.branches.entries()].map(([n, s]) => mkBranch(n, s, true));
    local.sort((a, b) => (a.isHead ? -1 : b.isHead ? 1 : a.name === "main" ? -1 : b.name === "main" ? 1 : a.name.localeCompare(b.name)));
    const remoteBranches = [...this.remote.entries()].map(([n, s]) => mkBranch(n, s, false)).sort((a, b) => a.name.localeCompare(b.name));
    return {
      head: this.headBranch ?? this.headSha,
      local,
      remotes: [...this.remoteUrls].map(([name, url]) => ({ name, url, branches: remoteBranches.filter((b) => b.name.startsWith(name + "/")) })),
      tags: [...this.tags.entries()].map(([name, sha]) => ({ name, sha })).reverse(),
      stashes: this.stashes.map((s, index) => ({ index, message: s.message, sha: s.sha })),
    };
  }

  status(): Status {
    const up = this.headBranch ? this.upstream.get(this.headBranch) ?? null : null;
    const upSha = up ? this.remote.get(up) : undefined;
    const ab = upSha && this.headSha ? this.aheadBehind(this.headSha, upSha) : { ahead: 0, behind: 0 };
    const change = (f: WFile, staged: boolean): FileChange => {
      const parts = f.parts.filter((p) => p.staged === staged);
      const binary = parts.some((p) => !p.hunk);
      const n = countHunks(parts.flatMap((p) => (p.hunk ? [p.hunk] : [])));
      const partial = f.parts.some((p) => p.staged !== staged);
      let kind = f.kind;
      if (staged && (kind === "untracked" || kind === "conflicted")) kind = kind === "untracked" ? "added" : "modified";
      if (!staged && partial && kind === "untracked") kind = "modified";
      return { path: f.path, oldPath: f.oldPath, kind, added: binary ? null : n.added, removed: binary ? null : n.removed, ...(f.lfs ? { lfs: true } : {}), ...(f.submodule ? { submodule: f.submodule } : {}) };
    };
    return {
      branch: this.headBranch,
      upstream: up,
      ...ab,
      staged: this.files.filter((f) => f.parts.some((p) => p.staged)).map((f) => change(f, true)),
      unstaged: this.files.filter((f) => f.parts.some((p) => !p.staged)).map((f) => change(f, false)),
      operation: this.operation,
      ...(this.squashMsg && !this.operation ? { squash: true } : {}),
      ...(this.bisect ? { bisect: this.bisectState() } : {}),
    };
  }

  private file(path: string): WFile {
    const f = this.files.find((f) => f.path === path);
    if (!f) fail("notFound", `pathspec '${path}' did not match any files`);
    return f;
  }

  diff(target: DiffTarget, path: string): FileDiff {
    if (target.type === "commit") return this.commitDiff(target.sha, path);
    if (target.type === "range") return this.commitDiff(target.from + (target.to ?? "wt"), path, true);
    const f = this.file(path);
    const parts = f.parts.filter((p) => p.staged === (target.type === "staged"));
    const binary = parts.some((p) => !p.hunk);
    const hunks = binary ? [] : parts.map((p) => p.hunk!);
    // Conflicted files and the cut-off last hunk of a truncated diff must not be staged.
    const marked = hunks.map((h, i) => ({ ...h, complete: f.kind !== "conflicted" && !(f.truncated && i === hunks.length - 1) }));
    return { path, oldPath: f.oldPath, binary, truncated: !!f.truncated, hunks: marked, ...(f.lfs ? { lfs: true } : {}) };
  }

  private commitFiles(sha: string): FileChange[] {
    const r = rng(hashStr(sha));
    const n = r.int(1, 6);
    const picked = new Set<string>();
    const out: FileChange[] = [];
    for (let i = 0; i < n; i++) {
      const path = r.pick(PATHS);
      if (picked.has(path)) continue;
      picked.add(path);
      const kind: ChangeKind = r.chance(0.12) ? "added" : r.chance(0.06) ? "deleted" : "modified";
      const h = this.commitHunks(sha, path, kind);
      const c = countHunks(h);
      out.push({ path, oldPath: null, kind, added: c.added, removed: c.removed });
    }
    if (r.chance(0.08)) out.push({ path: "assets/icon.png", oldPath: null, kind: "modified", added: null, removed: null });
    if (r.chance(0.06)) out.push({ path: "src/graph/draw.ts", oldPath: "src/graph/render.ts", kind: "renamed", added: 2, removed: 1 });
    return out;
  }

  private commitHunks(sha: string, path: string, kind: ChangeKind): Hunk[] {
    const seed = hashStr(sha + path);
    if (kind === "added") return makeHunks(path, seed, 1, { onlyAdd: true, size: 12 });
    if (kind === "deleted") return makeHunks(path, seed, 1, { onlyRemove: true, size: 10 });
    return makeHunks(path, seed, 1 + (seed % 3));
  }

  private commitDiff(sha: string, path: string, range = false): FileDiff {
    const fc = (range ? this.compareFiles(sha) : this.commitFiles(sha)).find((f) => f.path === path);
    if (!fc) fail("notFound", `${path}: not in ${sha.slice(0, 7)}`);
    if (fc.added === null) return { path, oldPath: null, binary: true, truncated: false, hunks: [] };
    if (fc.kind === "renamed") return { path, oldPath: fc.oldPath, binary: false, truncated: false, hunks: makeHunks(path, 3, 1, { size: 2 }) };
    return { path, oldPath: null, binary: false, truncated: false, hunks: this.commitHunks(sha, path, fc.kind) };
  }

  commitDetail(sha: string): CommitDetail {
    const st = this.stashDetail(sha);
    if (st) return st;
    const c = this.bySha.get(sha) ?? this.lost.get(sha) ?? [...this.bySha.values()].find((c) => c.sha.startsWith(sha));
    if (!c) fail("notFound", `unknown revision ${sha}`);
    return {
      sha: c.sha,
      parents: c.parents,
      author: c.author,
      email: c.email,
      time: c.time,
      committer: c.author,
      commitTime: c.time + 40,
      message: c.body ? `${c.summary}\n\n${c.body}` : c.summary,
      files: this.commitFiles(c.sha),
      filesTruncated: false,
    };
  }

  // ───────────── mutations ─────────────

  stage(paths: string[]): Event[] {
    for (const p of paths) {
      const f = this.file(p);
      f.parts.forEach((x) => (x.staged = true));
      if (f.kind === "conflicted") f.kind = "modified";
    }
    return [{ type: "indexChanged" }];
  }

  unstage(paths: string[]): Event[] {
    for (const p of paths) this.file(p).parts.forEach((x) => (x.staged = false));
    return [{ type: "indexChanged" }];
  }

  private hunkPart(path: string, hunk: number, staged: boolean, hunkId?: string | null): Part {
    const f = this.file(path);
    if (f.kind === "conflicted") fail("conflict", `${path}: unmerged path`);
    const list = f.parts.filter((p) => p.staged === staged && p.hunk);
    const part = list[hunk];
    if (!part || (hunkId && hunkIdOf(part.hunk!) !== hunkId)) fail("conflict", "hunk changed since it was shown");
    return part;
  }

  stageHunk(path: string, hunk: number, reverse: boolean, hunkId?: string | null): Event[] {
    const part = this.hunkPart(path, hunk, reverse, hunkId);
    part.staged = !reverse;
    return [{ type: "indexChanged" }];
  }

  discard(paths: string[]): Event[] {
    for (const p of paths) {
      const f = this.file(p);
      f.parts = f.parts.filter((x) => x.staged);
      if (!f.parts.length) this.files.splice(this.files.indexOf(f), 1);
    }
    return [{ type: "workTreeChanged", paths }];
  }

  private newCommit(parents: string[], summary: string, body: string): string {
    const a = AUTHORS[0];
    this.clock = Math.max(this.clock + 1, Math.floor(Date.now() / 1000));
    const c: MockCommit = { sha: this.r.sha(), parents, summary, body, author: a.name, email: a.email, time: this.clock };
    this.bySha.set(c.sha, c);
    this.commits.unshift(c);
    return c.sha;
  }

  /** `git format-patch --stdout`: an mbox of made-up diffs for the named commits (or `base..tip`). */
  formatPatch(shas: string[], base: string | null): { name: string; text: string; commits: number } {
    const at = (rev: string) => (rev === "HEAD" ? this.headSha! : (this.branches.get(rev) ?? this.remote.get(rev) ?? rev));
    let list = shas.map((s) => this.bySha.get(at(s)) ?? fail("notFound", `bad revision '${s}'`));
    if (base) {
      const have = this.reach(at(base));
      list = [...this.reach(at(shas[0]))].filter((x) => !have.has(x)).map((x) => this.bySha.get(x)!).filter((c) => c.parents.length < 2).sort((a, b) => a.time - b.time);
      if (!list.length) fail("badRequest", "there are no commits to export");
    } else if (list.some((c) => c.parents.length > 1)) fail("badRequest", "it is a merge or empty commit: it has no patch");
    const text = list
      .map(
        (c, i) =>
          `From ${c.sha} Mon Sep 17 00:00:00 2001\nFrom: ${c.author} <${c.email}>\nSubject: [PATCH${list.length > 1 ? ` ${i + 1}/${list.length}` : ""}] ${c.summary}\n\n---\n src/graph/lanes.ts | 2 +-\n\ndiff --git a/src/graph/lanes.ts b/src/graph/lanes.ts\n--- a/src/graph/lanes.ts\n+++ b/src/graph/lanes.ts\n@@ -1 +1 @@\n-const MAX = 64;\n+const MAX = 128;\n-- \n2.45.0\n\n`,
      )
      .join("");
    const slug = list[0].summary.replace(/[^\w가-힣.]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 52);
    return { name: list.length > 1 ? `${list.length}-patches-${at(shas[0]).slice(0, 7)}.patch` : `0001-${slug || list[0].sha.slice(0, 7)}.patch`, text, commits: list.length };
  }

  /** `git am` / `git apply`. A patch that mentions "conflict" stops `am`; "stale" does not apply. */
  applyPatch(text: string, mode: PatchMode): Event[] {
    if (/stale/i.test(text)) fail("gitFailed", "error: patch failed: src/graph/lanes.ts:1\nerror: src/graph/lanes.ts: patch does not apply");
    const paths = [...new Set([...text.matchAll(/^diff --git a\/.* b\/(.*)$/gm)].map((m) => m[1]))];
    if (mode === "apply") {
      if (!paths.length) fail("gitFailed", "error: No valid patches in input");
      for (const path of paths) this.files = [...this.files.filter((f) => f.path !== path), this.modified(path, 1)];
      return [{ type: "workTreeChanged", paths }];
    }
    if (this.operation) fail("badRequest", `a ${this.operation} is in progress; finish or abort it first`);
    if (this.files.some((f) => f.parts.some((p) => p.staged))) fail("badRequest", "there are staged changes; commit or stash them first");
    const subjects = [...text.matchAll(/^Subject: (?:\[PATCH[^\]]*\] )?(.*)$/gm)].map((m) => m[1]);
    if (/conflict/i.test(text)) {
      this.operation = "am";
      this.opSubject = { summary: subjects[0] ?? "patch", parent: this.headSha! };
      const bad = this.modified(paths[0] ?? "src/boot.c", 2);
      bad.kind = "conflicted";
      this.files = [...this.files.filter((f) => f.path !== bad.path), bad];
      fail("conflict", `git am stopped\nApplying: ${subjects[0]}\nCONFLICT (content): Merge conflict in ${bad.path}\nPatch failed at 0001 ${subjects[0]}`);
    }
    for (const subject of subjects.length ? subjects : ["patch"]) this.moveHead(this.newCommit(this.headSha ? [this.headSha] : [], subject, ""));
    return [{ type: "refsChanged", total: this.commits.length }];
  }

  /** Someone else committed on the server: `n` new commits on top of HEAD (browser tests). */
  externalCommits(n: number): Event[] {
    let head = this.headSha;
    for (let i = 0; i < n; i++) {
      head = this.newCommit(head ? [head] : [], `Remote commit ${++this.changeSeq}`, "");
      this.moveHead(head);
    }
    return [{ type: "refsChanged", total: this.commits.length }];
  }

  private moveHead(sha: string) {
    this.headSha = sha;
    if (this.headBranch) this.branches.set(this.headBranch, sha);
    this.dirty();
  }

  commit(message: string, amend: boolean, signOff = false): Event[] {
    if (signOff) message = `${message.trimEnd()}\n\nSigned-off-by: ${AUTHORS[0].name} <${AUTHORS[0].email}>`;
    const staged = this.files.some((f) => f.parts.some((p) => p.staged));
    if (!message.trim()) fail("badRequest", "Aborting commit due to empty commit message.");
    if (!staged && !amend) fail("gitFailed", "nothing added to commit but untracked files present");
    if (this.files.some((f) => f.kind === "conflicted")) fail("conflict", "error: Committing is not possible because you have unmerged files.");
    const [summary, ...rest] = message.split("\n");
    const body = rest.join("\n").trim();
    let parents = this.headSha ? [this.headSha] : [];
    if (amend) {
      if (!this.headSha) fail("gitFailed", "fatal: You have nothing to amend.");
      const old = this.bySha.get(this.headSha)!;
      parents = old.parents;
      const refd = [...this.branches.values(), ...this.remote.values(), ...this.tags.values()].filter((s) => s === old.sha).length;
      if (refd <= (this.headBranch ? 1 : 0) && this.commits[0]?.sha === old.sha) {
        this.commits.shift();
        this.bySha.delete(old.sha);
      }
    } else if (this.operation === "merge" && this.mergeHead && this.headSha) {
      parents = [this.headSha, this.mergeHead];
      this.operation = null;
      this.mergeHead = null;
    } else if (this.operation) {
      this.operation = null;
      this.mergeHead = null;
      this.opSubject = null;
    }
    const sha = this.newCommit(parents, summary, body);
    if (this.headBranch && !this.branches.has(this.headBranch)) this.branches.set(this.headBranch, sha);
    this.moveHead(sha);
    for (const f of this.files) {
      f.parts = f.parts.filter((p) => !p.staged);
      if (f.parts.length && (f.kind === "untracked" || f.kind === "added")) f.kind = "modified";
    }
    this.files = this.files.filter((f) => f.parts.length);
    this.squashMsg = null;
    return [{ type: "indexChanged" }, { type: "refsChanged", total: this.commits.length }];
  }

  checkout(branch: string): Event[] {
    if (this.files.some((f) => f.kind === "conflicted")) fail("conflict", "error: you need to resolve your current index first");
    if (this.branches.has(branch)) {
      this.headBranch = branch;
      this.headSha = this.branches.get(branch)!;
    } else if (this.remote.has(branch)) {
      const local = branch.replace(/^[^/]+\//, "");
      if (!this.branches.has(local)) {
        this.branches.set(local, this.remote.get(branch)!);
        this.upstream.set(local, branch);
      }
      this.headBranch = local;
      this.headSha = this.branches.get(local)!;
    } else if (this.bySha.has(branch)) {
      this.headBranch = null;
      this.headSha = branch;
    } else if (this.tags.has(branch)) {
      // A tag name checks out the tagged commit, detached.
      this.headBranch = null;
      this.headSha = this.tags.get(branch)!;
    } else fail("gitFailed", `error: pathspec '${branch}' did not match any file(s) known to git`);
    this.dirty();
    return [{ type: "refsChanged", total: this.commits.length }, { type: "workTreeChanged", paths: [] }];
  }

  createBranch(name: string, start: string | null, checkout: boolean): Event[] {
    this.reflogMoves();
    if (start) this.revive(start);
    if (!/^[\w./-]+$/.test(name) || name.endsWith("/") || name.includes("..")) fail("badRequest", `fatal: '${name}' is not a valid branch name`);
    if (this.branches.has(name)) fail("gitFailed", `fatal: a branch named '${name}' already exists`);
    const sha = start ? this.bySha.get(start)?.sha ?? this.branches.get(start) ?? this.remote.get(start) : this.headSha;
    if (!sha) fail("gitFailed", "fatal: not a valid object name: 'HEAD'");
    this.branches.set(name, sha);
    if (checkout) {
      this.headBranch = name;
      this.headSha = sha;
    }
    this.dirty();
    return [{ type: "refsChanged", total: this.commits.length }];
  }

  deleteBranch(name: string, force: boolean): Event[] {
    if (name === this.headBranch) fail("gitFailed", `error: Cannot delete branch '${name}' checked out`);
    if (!this.branches.has(name)) fail("notFound", `error: branch '${name}' not found.`);
    if (!force && this.headSha && !this.reach(this.headSha).has(this.branches.get(name)!))
      fail("gitFailed", `error: The branch '${name}' is not fully merged.`);
    this.branches.delete(name);
    this.upstream.delete(name);
    this.dirty();
    return [{ type: "refsChanged", total: this.commits.length }];
  }

  renameBranch(from: string, to: string): Event[] {
    const sha = this.branches.get(from);
    if (!sha) fail("notFound", `error: branch '${from}' not found.`);
    this.branches.delete(from);
    this.branches.set(to, sha);
    if (this.headBranch === from) this.headBranch = to;
    this.dirty();
    return [{ type: "refsChanged", total: this.commits.length }];
  }

  merge(branch: string, mode: MergeMode = "default"): Event[] {
    const sha = this.branches.get(branch) ?? this.remote.get(branch);
    if (!sha || !this.headSha) fail("notFound", `merge: ${branch} - not something we can merge`);
    if (this.reach(this.headSha).has(sha)) return [];
    if (mode === "ffOnly") {
      if (!this.reach(sha).has(this.headSha)) fail("gitFailed", "fatal: Not possible to fast-forward, aborting.");
      this.moveHead(sha);
      return [{ type: "refsChanged", total: this.commits.length }];
    }
    if (mode === "squash") {
      const mine = this.reach(this.headSha);
      const taken = [...this.reach(sha)].filter((x) => !mine.has(x)).map((x) => this.bySha.get(x)!).sort((a, b) => b.time - a.time);
      this.squashMsg = `Squashed commit of the following:\n\n${taken.map((c) => `commit ${c.sha}\nAuthor: ${c.author} <${c.email}>\n\n    ${c.summary}\n`).join("\n")}`;
      const staged = this.modified("src/graph/squashed.ts", 2);
      staged.parts.forEach((p) => (p.staged = true));
      this.files = [...this.files.filter((f) => f.path !== staged.path), staged];
      return [{ type: "indexChanged" }, { type: "workTreeChanged", paths: [staged.path] }];
    }
    this.moveHead(this.newCommit([this.headSha, sha], `Merge branch '${branch}'`, ""));
    return [{ type: "refsChanged", total: this.commits.length }];
  }

  fetchLines(): string[] {
    return [
      "remote: Enumerating objects: 12, done.",
      "remote: Counting objects: 100% (12/12), done.",
      "remote: Compressing objects: 100% (5/5), done.",
      "Receiving objects: 100% (7/7), 2.31 KiB | 2.31 MiB/s, done.",
      "Resolving deltas: 100% (3/3), done.",
      `From git.example.com:team/${this.name}`,
    ];
  }

  fetch(remote: string | null = null, prune = false, refspecs: string[] = []): Event[] {
    void remote;
    // Forge PR checkout: +refs/pull/N/head:refs/remotes/origin/pr/N lands on a recent commit.
    const pr = refspecs.map((r) => r.split(":refs/remotes/")[1]).filter((x): x is string => !!x);
    if (pr.length) {
      for (const name of pr) this.remote.set(name, this.commits[Math.min(3, this.commits.length - 1)].sha);
      this.dirty();
      return [{ type: "refsChanged", total: this.commits.length }];
    }
    if (prune) for (const k of [...this.remote.keys()]) if (k.includes("stale")) this.remote.delete(k);
    if (!this.remote.has("origin/main")) return [];
    if (!this.fetchedOnce) {
      this.fetchedOnce = true;
      const o = this.newCommit([this.remote.get("origin/main")!], "Bump serde to 1.0.215", "");
      this.remote.set("origin/main", o);
      this.dirty();
      return [{ type: "refsChanged", total: this.commits.length }];
    }
    return [];
  }

  pull(mode: PullMode = "default"): Event[] {
    if (!this.headBranch) fail("gitFailed", "You are not currently on a branch.\nPlease specify which branch you want to merge with.");
    const up = this.upstream.get(this.headBranch);
    const upSha = up && this.remote.get(up);
    if (!upSha) fail("gitFailed", "There is no tracking information for the current branch.");
    const ab = this.aheadBehind(this.headSha!, upSha);
    if (!ab.behind) return [];
    if (ab.ahead && mode === "fastForwardOnly") fail("gitFailed", "fatal: Not possible to fast-forward, aborting.");
    if (ab.ahead && mode === "rebase") return this.rebase(up);
    if (!ab.ahead) this.moveHead(upSha);
    else this.moveHead(this.newCommit([this.headSha!, upSha], `Merge branch '${up.replace(/^origin\//, "")}' of git.example.com:team/${this.name}`, ""));
    return [{ type: "refsChanged", total: this.commits.length }, { type: "workTreeChanged", paths: [] }];
  }

  push(force: boolean, setUpstream: boolean, tags = false, branch: string | null = null): Event[] {
    if (tags) for (const t of this.tags.keys()) this.remoteTags.add(t);
    const name = branch ?? this.headBranch;
    const tip = name ? this.branches.get(name) : undefined;
    if (!name || !tip) fail("gitFailed", "fatal: You are not currently on a branch.");
    let up = this.upstream.get(name);
    if (!up) {
      if (!setUpstream && !branch) fail("gitFailed", `fatal: The current branch ${name} has no upstream branch.`);
      up = `origin/${name}`;
      if (setUpstream) this.upstream.set(name, up);
    }
    const upSha = this.remote.get(up);
    if (upSha && !force && this.aheadBehind(tip, upSha).behind)
      fail(
        "gitFailed",
        `To git.example.com:team/${this.name}.git\n ! [rejected]        ${this.headBranch} -> ${this.headBranch} (non-fast-forward)\nerror: failed to push some refs to 'git.example.com:team/${this.name}.git'\nhint: Updates were rejected because the tip of your current branch is behind\nhint: its remote counterpart. Pull first, then push again.`,
      );
    this.remote.set(up, tip);
    this.dirty();
    return [{ type: "refsChanged", total: this.commits.length }];
  }

  deleteRemoteBranch(remote: string, name: string): Event[] {
    const key = `${remote}/${name}`;
    if (!this.remote.has(key)) fail("gitFailed", `error: unable to delete '${name}': remote ref does not exist`);
    this.remote.delete(key);
    for (const [b, up] of this.upstream) if (up === key) this.upstream.delete(b);
    this.dirty();
    return [{ type: "refsChanged", total: this.commits.length }];
  }

  stashSave(message: string | null, includeUntracked: boolean, paths: string[] | null = null): Event[] {
    const take = this.files.filter((f) => (includeUntracked || f.kind !== "untracked") && (!paths || paths.includes(f.path)));
    if (!take.length) fail("gitFailed", "No local changes to save");
    this.files = this.files.filter((f) => !take.includes(f));
    this.stashes.unshift({ message: `On ${this.headBranch ?? "(no branch)"}: ${message ?? "작업 중"}`, sha: this.r.sha(), files: take });
    return [{ type: "refsChanged", total: this.commits.length }, { type: "workTreeChanged", paths: take.map((f) => f.path) }, { type: "indexChanged" }];
  }

  /** A stash made by someone else (no event): moves every index, so the client's list goes stale. */
  pushStashQuietly() {
    this.stashes.unshift({ message: "On main: 다른 사람의 Stash", sha: this.r.sha(), files: [this.modified("README.md", 1)] });
  }

  stashApply(index: number, drop: boolean): Event[] {
    const s = this.stashes[index];
    if (!s) fail("notFound", `stash@{${index}} is not a valid reference`);
    for (const f of s.files) {
      if (this.files.some((x) => x.path === f.path)) fail("conflict", `error: Your local changes to ${f.path} would be overwritten`);
    }
    this.files.push(...s.files.map((f) => ({ ...f, parts: f.parts.map((p) => ({ ...p, staged: false })) })));
    if (drop) this.stashes.splice(index, 1);
    return [{ type: "refsChanged", total: this.commits.length }, { type: "workTreeChanged", paths: s.files.map((f) => f.path) }];
  }

  stashDrop(index: number): Event[] {
    if (!this.stashes[index]) fail("notFound", `stash@{${index}} is not a valid reference`);
    this.stashes.splice(index, 1);
    return [{ type: "refsChanged", total: this.commits.length }];
  }

  stashClear(): Event[] {
    this.stashes = [];
    return [{ type: "refsChanged", total: this.commits.length }];
  }

  stashSha(index: number): string | undefined {
    return this.stashes[index]?.sha;
  }

  /** Stash contents as a commit detail, so the commit panel can show them. */
  stashDetail(sha: string): CommitDetail | null {
    const st = this.stashes.find((x) => x.sha === sha);
    if (!st) return null;
    return {
      sha,
      parents: this.headSha ? [this.headSha] : [],
      author: AUTHORS[0].name,
      email: AUTHORS[0].email,
      time: this.clock - 3600,
      committer: AUTHORS[0].name,
      commitTime: this.clock - 3600,
      message: st.message,
      files: st.files.map((wf) => {
        const n = countHunks(wf.parts.flatMap((p) => (p.hunk ? [p.hunk] : [])));
        return { path: wf.path, oldPath: wf.oldPath, kind: wf.kind === "untracked" ? "added" : wf.kind, added: n.added, removed: n.removed };
      }),
      filesTruncated: false,
    };
  }

  /** Splits one hunk: the chosen add/remove lines move to the other side. */
  stageLines(path: string, hunk: number, lines: number[], reverse: boolean, hunkId?: string | null): Event[] {
    const part = this.hunkPart(path, hunk, reverse, hunkId);
    const f = this.file(path);
    const h = part.hunk!;
    const chosen = new Set(lines);
    const pick = (want: boolean) =>
      h.lines.filter((l, i) => l.kind === "context" || l.kind === "noNewline" || chosen.has(i) === want);
    const moved = pick(true);
    const kept = pick(false);
    const changed = (ls: typeof h.lines) => ls.some((l) => l.kind === "add" || l.kind === "remove");
    const mk = (ls: typeof h.lines) => withId({ ...h, lines: ls, oldLines: ls.filter((l) => l.kind !== "add").length, newLines: ls.filter((l) => l.kind !== "remove").length });
    const idx = f.parts.indexOf(part);
    const next: Part[] = [];
    if (changed(moved)) next.push({ hunk: mk(moved), staged: !reverse });
    if (changed(kept)) next.push({ hunk: mk(kept), staged: reverse });
    f.parts.splice(idx, 1, ...next);
    return [{ type: "indexChanged" }];
  }

  discardHunk(path: string, hunk: number, lines: number[] | null, hunkId?: string | null): Event[] {
    const part = this.hunkPart(path, hunk, false, hunkId);
    const f = this.file(path);
    if (!lines) f.parts.splice(f.parts.indexOf(part), 1);
    else {
      const drop = new Set(lines);
      const ls = part.hunk!.lines.filter((l, i) => !drop.has(i) || l.kind === "context");
      if (ls.some((l) => l.kind === "add" || l.kind === "remove")) part.hunk = withId({ ...part.hunk!, lines: ls });
      else f.parts.splice(f.parts.indexOf(part), 1);
    }
    if (!f.parts.length) this.files.splice(this.files.indexOf(f), 1);
    return [{ type: "workTreeChanged", paths: [path] }];
  }

  ignore(pattern: string): Event[] {
    const re = globToRe(pattern);
    // Like .gitignore: a pattern without a slash matches the name in any folder.
    const base = pattern.includes("/") ? null : globToRe(pattern);
    this.files = this.files.filter((x) => !(x.kind === "untracked" && (re.test(x.path) || base?.test(x.path.split("/").pop()!) || x.path.startsWith(pattern.replace(/\/$/, "") + "/"))));
    let gi = this.files.find((x) => x.path === ".gitignore");
    if (!gi) {
      gi = this.modified(".gitignore", 1, "modified");
      gi.parts = [{ hunk: withId({ header: "@@ -1 +1,2 @@", oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [{ kind: "context", oldNo: 1, newNo: 1, text: "node_modules/" }, { kind: "add", oldNo: null, newNo: 2, text: pattern }] }), staged: false }];
      this.files.push(gi);
    }
    return [{ type: "workTreeChanged", paths: [".gitignore"] }];
  }

  template(): string | null {
    if (hashHas("tpl")) return "Add feature\n\n# Describe what and why.\nWhy this change";
    return this.name === "ratatosk" ? "\n\n# 무엇을 왜 바꿨는지 적으세요.\n# Co-authored-by: 이름 <메일>" : null;
  }

  compareFiles(key: string): FileChange[] {
    const a = this.commitFiles(key);
    const b = this.commitFiles(key + "x");
    const seen = new Set<string>();
    return [...a, ...b].filter((x) => (seen.has(x.path) ? false : (seen.add(x.path), true)));
  }

  compare(from: string, to: string | null): { files: FileChange[]; truncated: boolean } {
    // `A...B` (early conflict warning): what B changed since its merge base with A. Teammates'
    // branches touch a couple of files the work tree also changed, so the warning shows.
    const range = /^(.+)\.\.\.(.+)$/.exec(from);
    if (range && to === null) {
      const [, a, b] = range;
      const files: FileChange[] = [{ path: `docs/notes-${b.slice(0, 6)}.md`, oldPath: null, kind: "modified", added: 3, removed: 0 }];
      if (a === this.headSha) {
        // Some teammates' branches touch a file the work tree also changed.
        const wt = this.status();
        const own = [...wt.unstaged, ...wt.staged].filter((f) => f.kind !== "untracked" && f.added !== null);
        const pick = [...b].reduce((n, c) => n + c.charCodeAt(0), 0) % 3;
        if (pick !== 2 && own[pick]) files.push({ ...own[pick], added: 4, removed: 1 });
      }
      return { files, truncated: false };
    }
    if (!this.bySha.has(from) && !this.branches.has(from)) fail("notFound", `unknown revision ${from}`);
    return { files: this.compareFiles(from + (to ?? "wt")), truncated: false };
  }

  fileHistory(path: string, limit: number): HistoryEntry[] {
    const out: HistoryEntry[] = [];
    for (const c of this.commits) {
      if (out.length >= limit) break;
      if (this.commitFiles(c.sha).some((x) => x.path === path) || hashStr(c.sha + path) % 9 === 0)
        out.push({ sha: c.sha, short: c.sha.slice(0, 7), summary: c.summary, author: c.author, time: c.time, path });
    }
    return out;
  }

  blame(path: string): { lines: BlameLine[]; truncated: boolean } {
    const r = rng(hashStr(path));
    const pool = this.commits.slice(0, 200);
    const n = 60;
    const lines: BlameLine[] = [];
    let cur = pool[0];
    const body = makeHunks(path, hashStr(path), 6, { onlyAdd: true, size: 10 }).flatMap((h) => h.lines.map((l) => l.text));
    for (let i = 0; i < n; i++) {
      if (i === 0 || r.chance(0.25)) cur = r.pick(pool);
      lines.push({ sha: cur.sha, author: cur.author, time: cur.time, summary: cur.summary, lineNo: i + 1, text: body[i % body.length] });
    }
    return { lines, truncated: false };
  }

  checkoutCommit(sha: string): Event[] {
    return this.checkout(sha);
  }

  cherryPick(sha: string): Event[] {
    this.reflogMoves();
    this.revive(sha);
    const c = this.bySha.get(sha);
    if (!c || !this.headSha) fail("notFound", `bad revision '${sha}'`);
    if (hashStr(sha) % 5 === 0) {
      // Every few commits conflict, so the in-progress flow can be tried.
      this.operation = "cherry-pick";
      this.mergeHead = sha;
      this.opSubject = { summary: c.summary, parent: this.headSha };
      const cf = this.modified("src/graph/lanes.ts", 1);
      cf.kind = "conflicted";
      this.files = this.files.filter((x) => x.path !== cf.path).concat(cf);
      return [{ type: "indexChanged" }, { type: "workTreeChanged", paths: [cf.path] }];
    }
    this.moveHead(this.newCommit([this.headSha], c.summary, c.body ? `${c.body}\n\n(cherry picked from commit ${sha})` : `(cherry picked from commit ${sha})`));
    this.note("cherry-pick", c.summary);
    return [{ type: "refsChanged", total: this.commits.length }];
  }

  revert(sha: string): Event[] {
    const c = this.bySha.get(sha);
    if (!c || !this.headSha) fail("notFound", `bad revision '${sha}'`);
    if (c.parents.length > 1) fail("gitFailed", `error: commit ${sha} is a merge but no -m option was given.\nfatal: revert failed`);
    this.moveHead(this.newCommit([this.headSha], `Revert "${c.summary}"`, `This reverts commit ${sha}.`));
    return [{ type: "refsChanged", total: this.commits.length }];
  }

  reset(target: string, mode: ResetMode): Event[] {
    this.reflogMoves();
    this.revive(target);
    const sha = this.bySha.get(target)?.sha ?? this.branches.get(target) ?? this.resolveRel(target);
    if (!sha) fail("notFound", `ambiguous argument '${target}'`);
    const dropped = this.headSha ? [...this.reach(this.headSha)].filter((x) => !this.reach(sha).has(x)) : [];
    this.moveHead(sha);
    this.note("reset", `moving to ${target}`);
    if (mode === "hard") this.files = [];
    else if (mode === "mixed") this.files.forEach((x) => x.parts.forEach((p) => (p.staged = false)));
    else if (dropped.length) {
      // Soft: what those commits changed comes back staged.
      const f = this.modified(this.commitFiles(dropped[0])[0]?.path ?? "README.md", 1);
      f.parts.forEach((p) => (p.staged = true));
      if (!this.files.some((x) => x.path === f.path)) this.files.push(f);
    }
    this.prune();
    this.dirty();
    return [{ type: "refsChanged", total: this.commits.length }, { type: "indexChanged" }, { type: "workTreeChanged", paths: [] }];
  }

  // ── interactive rebase ──

  rebasePlan(onto: string, keepMerges = false): { ontoSha: string; headSha: string; branch: string; commits: PlanCommit[]; lines?: PlanLine[] } {
    if (!this.headBranch || !this.headSha) fail("badRequest", "HEAD is detached: check out a branch first");
    const ontoSha = this.bySha.get(onto)?.sha ?? this.branches.get(onto) ?? this.remote.get(onto) ?? this.tags.get(onto);
    if (!ontoSha) fail("notFound", `unknown revision '${onto}'`);
    const base = this.reach(ontoSha);
    const list = [...this.reach(this.headSha)].filter((x) => !base.has(x)).map((x) => this.bySha.get(x)!);
    if (keepMerges) {
      if (this.files.length) fail("badRequest", "cannot rebase with merges: your work tree has uncommitted changes");
      const todo = this.mergeTodo(ontoSha);
      return {
        ontoSha,
        headSha: this.headSha,
        branch: this.headBranch,
        commits: todo.map((t) => ({ sha: t.c.sha, short: t.c.sha.slice(0, 7), summary: t.c.summary, author: t.c.author, time: t.c.time, ...(t.c.parents.length > 1 ? { merge: true } : {}) })),
        lines: todo.map((t) => ({ kind: t.c.parents.length > 1 ? "merge" : "pick", line: `${t.c.parents.length > 1 ? "merge" : "pick"} ${t.c.sha.slice(0, 7)} ${t.c.summary}`, sha: t.c.sha, segment: t.seg })),
      };
    }
    if (list.some((c) => c.parents.length > 1)) fail("badRequest", "the range contains merge commits");
    list.sort((a, b) => a.time - b.time);
    return {
      ontoSha,
      headSha: this.headSha,
      branch: this.headBranch,
      commits: list.map((c) => ({ sha: c.sha, short: c.sha.slice(0, 7), summary: c.summary, author: c.author, time: c.time })),
    };
  }

  /**
   * Todo order of a --rebase-merges plan: oldest first, a merge after both of its sides. Picks of one
   * line of history share a segment; a side branch and everything after a merge start a new one.
   */
  private mergeTodo(ontoSha: string): { c: MockCommit; seg: number }[] {
    const base = this.reach(ontoSha);
    const out: { c: MockCommit; seg: number }[] = [];
    const seen = new Set<string>();
    let seg = 0;
    const walk = (sha: string) => {
      const c = this.bySha.get(sha);
      if (!c || base.has(sha) || seen.has(sha)) return;
      seen.add(sha);
      if (c.parents.length > 1) {
        walk(c.parents[0]);
        for (const p of c.parents.slice(1)) {
          if (!base.has(p) && !seen.has(p)) seg++;
          walk(p);
        }
        seg++;
        out.push({ c, seg: seg - 1 });
        return;
      }
      if (c.parents[0]) walk(c.parents[0]);
      out.push({ c, seg });
    };
    walk(this.headSha!);
    return out;
  }

  /** RebaseInteractive with keepMerges: merges are replayed on the rewritten sides, picks follow the steps. */
  private rebaseMerges(onto: string, steps: RebaseStep[]): Event[] {
    const plan = this.rebasePlan(onto, true);
    const todo = this.mergeTodo(plan.ontoSha);
    const base = this.reach(plan.ontoSha);
    const want = new Set(todo.filter((t) => t.c.parents.length === 1).map((t) => t.c.sha));
    if (steps.length !== want.size || steps.some((x) => !want.has(x.sha)) || new Set(steps.map((x) => x.sha)).size !== steps.length) fail("conflict", "the plan changed: reload it");
    if (steps.some((x) => x.action === "reword" && !x.message?.trim())) fail("badRequest", "reword needs a message");
    const segOf = new Map(todo.map((t) => [t.c.sha, t.seg]));
    const bySeg = new Map<number, RebaseStep[]>();
    for (const st of steps) bySeg.set(segOf.get(st.sha)!, [...(bySeg.get(segOf.get(st.sha)!) ?? []), st]);
    for (const g of bySeg.values()) {
      const f = g.find((x) => x.action !== "drop");
      if (f && (f.action === "squash" || f.action === "fixup")) fail("badRequest", "the first commit of a segment can't be squash or fixup");
    }
    const map = new Map<string, string>(); // old sha -> the new commit it became
    const tip = new Map<number, string>(); // segment -> its new tip
    const done = new Set<number>();
    const mapped = (sha: string) => {
      const s = segOf.get(sha);
      if (s !== undefined && done.has(s)) return tip.get(s)!;
      return map.get(sha) ?? (base.has(sha) && sha !== plan.ontoSha ? plan.ontoSha : sha);
    };
    let last = plan.ontoSha;
    for (const t of todo) {
      if (t.c.parents.length > 1) {
        const parents = t.c.parents.map((p, i) => (i === 0 || !base.has(p) ? mapped(p) : p));
        last = this.newCommit(parents, t.c.summary, t.c.body);
        map.set(t.c.sha, last);
        continue;
      }
      if (done.has(t.seg)) continue;
      let cur = mapped(t.c.parents[0]);
      done.add(t.seg);
      for (const st of bySeg.get(t.seg) ?? []) {
        const old = this.bySha.get(st.sha)!;
        if (st.action === "drop") {
          map.set(st.sha, cur);
          continue;
        }
        if (st.action === "squash" || st.action === "fixup") {
          const prev = this.bySha.get(cur)!;
          if (st.action === "squash") prev.body = [prev.body, old.summary, old.body].filter(Boolean).join("\n\n");
          map.set(st.sha, cur);
          continue;
        }
        const msg = st.action === "reword" ? st.message! : [old.summary, old.body].filter(Boolean).join("\n");
        const [sum, ...rest] = msg.split("\n");
        cur = this.newCommit([cur], sum, rest.join("\n").trim());
        map.set(st.sha, cur);
      }
      tip.set(t.seg, cur);
      last = cur;
    }
    this.moveHead(map.get(this.headSha!) ?? last);
    this.prune();
    return [{ type: "refsChanged", total: this.commits.length }, { type: "workTreeChanged", paths: [] }];
  }

  rebaseInteractive(onto: string, steps: RebaseStep[], keepMerges = false): Event[] {
    if (keepMerges) return this.rebaseMerges(onto, steps);
    const plan = this.rebasePlan(onto);
    const want = new Set(plan.commits.map((c) => c.sha));
    if (steps.length !== want.size || steps.some((x) => !want.has(x.sha)) || new Set(steps.map((x) => x.sha)).size !== steps.length)
      fail("conflict", "the plan changed: reload it");
    const first = steps.find((x) => x.action !== "drop");
    if (first && (first.action === "squash" || first.action === "fixup")) fail("badRequest", "the first commit can't be squash or fixup");
    if (steps.some((x) => x.action === "reword" && !x.message?.trim())) fail("badRequest", "reword needs a message");
    let cur = plan.ontoSha;
    for (const st of steps) {
      if (st.action === "drop") continue;
      const old = this.bySha.get(st.sha)!;
      if (st.action === "squash" || st.action === "fixup") {
        const prev = this.bySha.get(cur)!;
        if (st.action === "squash") {
          if (st.message?.trim()) {
            const [sum, ...rest] = st.message.split("\n");
            prev.summary = sum;
            prev.body = rest.join("\n").trim();
          } else prev.body = [prev.body, old.summary, old.body].filter(Boolean).join("\n\n");
        }
        continue;
      }
      const msg = st.action === "reword" ? st.message! : [old.summary, old.body].filter(Boolean).join("\n");
      const [sum, ...rest] = msg.split("\n");
      cur = this.newCommit([cur], sum, rest.join("\n").trim());
      const c = this.bySha.get(cur)!;
      c.author = old.author;
      c.email = old.email;
    }
    this.moveHead(cur);
    this.prune();
    return [{ type: "refsChanged", total: this.commits.length }, { type: "workTreeChanged", paths: [] }];
  }

  // ── reflog ──

  reflog(reference: string | null, limit: number): ReflogEntry[] {
    let moves = this.reflogMoves();
    const name = reference ?? "HEAD";
    if (reference !== null) {
      const tip = this.branches.get(reference);
      if (!tip) return [];
      const born = { sha: tip, action: "branch", message: "Created from main", date: (moves[moves.length - 1]?.date ?? this.clock) + 60 };
      moves =
        reference === this.headBranch
          ? [...moves.filter((m) => m.action !== "checkout"), born]
          : [{ sha: tip, action: "commit", message: this.bySha.get(tip)!.summary, date: born.date + 3600 }, born];
    }
    return moves.slice(0, limit).map((m, i) => ({ ...m, selector: `${name}@{${i}}`, reachable: this.bySha.has(m.sha) }));
  }

  private note(action: string, message: string) {
    if (this.headSha) this.reflogMoves().unshift({ sha: this.headSha, action, message, date: Math.floor(Date.now() / 1000) });
  }

  /** A lost commit gets a ref again: it and its lost ancestors go back into the graph. */
  private revive(sha: string) {
    const chain: MockCommit[] = [];
    for (let c = this.lost.get(sha); c && !this.bySha.has(c.sha); c = this.lost.get(c.parents[0])) {
      this.lost.delete(c.sha);
      this.bySha.set(c.sha, c);
      chain.push(c);
    }
    if (!chain.length) return;
    this.commits.unshift(...chain);
    this.dirty();
  }

  /** A made-up week of work: a reset, a deleted spike branch and an amend left commits behind. */
  private reflogMoves(): Move[] {
    if (this.moves) return this.moves;
    if (!this.headSha) return (this.moves = []);
    // its own generator: the seeded history above must not change
    const r = rng(hashStr(`${this.name}:reflog`));
    const up = (sha: string, n: number) => {
      for (let i = 0; i < n; i++) sha = this.bySha.get(sha)?.parents[0] ?? sha;
      return sha;
    };
    const head = this.headSha;
    const main = this.branches.get("main") ?? up(head, 2);
    const here = this.headBranch ?? "main";
    const now = Math.floor(Date.now() / 1000);
    const orphan = (parent: string, summary: string, minutes: number) => {
      const c: MockCommit = { sha: r.sha(), parents: [parent], summary, body: "", author: AUTHORS[0].name, email: AUTHORS[0].email, time: now - minutes * 60 };
      this.lost.set(c.sha, c);
      return c.sha;
    };
    const summary = (sha: string) => this.bySha.get(sha)?.summary ?? "";
    const page = orphan(up(head, 1), "Try a ring buffer for lane colors", 70);
    const batch = orphan(page, "WIP: batch lane layout by page", 42);
    const spike = orphan(main, "Spike: draw rows on a single canvas", 1560);
    const before = orphan(up(head, 5), "Fix scrol jump after fetch", 4320);
    const at = (sha: string, action: string, message: string, minutes: number): Move => ({ sha, action, message, date: now - minutes * 60 });
    return (this.moves = [
      at(head, "commit", summary(head), 6),
      at(up(head, 1), "reset", "moving to HEAD~2", 31),
      at(batch, "commit", "WIP: batch lane layout by page", 42),
      at(page, "commit", "Try a ring buffer for lane colors", 70),
      at(up(head, 1), "commit", summary(up(head, 1)), 135),
      at(up(head, 2), "checkout", `moving from ${here === "main" ? "release/0.1" : "main"} to ${here}`, 190),
      at(main, "merge", "origin/main: Fast-forward", 196),
      at(up(main, 1), "checkout", "moving from experiment/virtual-rows to main", 1500),
      at(spike, "commit", "Spike: draw rows on a single canvas", 1560),
      at(main, "checkout", "moving from main to experiment/virtual-rows", 1610),
      at(up(head, 3), "rebase", `(finish): returning to refs/heads/${here}`, 2900),
      at(up(head, 3), "rebase", `(pick): ${summary(up(head, 3))}`, 2901),
      at(main, "pull", "--rebase (start): checkout origin/main", 2902),
      at(up(head, 4), "amend", summary(up(head, 4)), 4300),
      at(before, "commit", "Fix scrol jump after fetch", 4320),
      at(up(head, 6), "clone", `from git@git.example.com:team/${this.name.replace(/\.git$/, "")}.git`, 9000),
    ]);
  }

  // ── undo / redo (snapshots of refs and the commit list) ──

  private undoStack: UndoRec[] = [];
  private redoStack: UndoRec[] = [];
  private undoSeq = 0;

  snapshot(): Snap {
    return { headBranch: this.headBranch, headSha: this.headSha, branches: new Map(this.branches), tags: new Map(this.tags), commits: this.commits.slice() };
  }

  private restore(sn: Snap) {
    this.headBranch = sn.headBranch;
    this.headSha = sn.headSha;
    this.branches = new Map(sn.branches);
    this.tags = new Map(sn.tags);
    for (const [k, c] of this.bySha) this.lost.set(k, c);
    this.commits = sn.commits.slice();
    this.bySha = new Map(this.commits.map((c) => [c.sha, c]));
    this.dirty();
  }

  /** Records a finished mutation made through the UI. */
  record(kind: UndoKind, detail: string | null, before: Snap) {
    this.undoStack.push({ id: ++this.undoSeq, kind, detail, time: Math.floor(Date.now() / 1000), before, after: this.snapshot() });
    this.redoStack = [];
  }

  private entry(r: UndoRec | undefined): UndoEntry | null {
    if (!r) return null;
    const blocked = this.operation ? "an operation is in progress" : null;
    return { id: r.id, label: r.kind, kind: r.kind, time: r.time, detail: r.detail, blocked };
  }

  undoInfo(): { undo: UndoEntry | null; redo: UndoEntry | null } {
    return { undo: this.entry(this.undoStack[this.undoStack.length - 1]), redo: this.entry(this.redoStack[this.redoStack.length - 1]) };
  }

  undo(id: number, redo: boolean): Event[] {
    const from = redo ? this.redoStack : this.undoStack;
    const to = redo ? this.undoStack : this.redoStack;
    const r = from[from.length - 1];
    if (!r || r.id !== id) fail("conflict", "the undo history moved on: try again");
    if (this.operation) fail("conflict", "an operation is in progress");
    if (this.headSha !== (redo ? r.before : r.after).headSha) fail("conflict", "HEAD moved since then; undoing would lose that work");
    from.pop();
    this.restore(redo ? r.after : r.before);
    to.push(r);
    return [{ type: "refsChanged", total: this.commits.length }, { type: "workTreeChanged", paths: [] }];
  }

  private resolveRel(target: string): string | undefined {
    const m = /^(.+)~(\d+)$/.exec(target);
    if (!m) return undefined;
    let sha = m[1] === "HEAD" ? this.headSha ?? undefined : this.bySha.get(m[1])?.sha ?? this.branches.get(m[1]);
    for (let i = 0; i < Number(m[2]) && sha; i++) sha = this.bySha.get(sha)?.parents[0];
    return sha;
  }

  operationAction(action: OperationAction): Event[] {
    if (this.bisect && action === "abort") return this.bisectReset();
    if (!this.operation && this.squashMsg && action === "abort") {
      this.squashMsg = null;
      this.files = this.files.filter((x) => !x.parts.every((p) => p.staged));
      return [{ type: "indexChanged" }, { type: "workTreeChanged", paths: [] }];
    }
    if (!this.operation) fail("badRequest", "There is no merge, rebase, cherry-pick or revert in progress.");
    if (action === "abort" || action === "skip") {
      this.files = this.files.filter((x) => x.kind !== "conflicted" && !x.parts.every((p) => p.staged));
      this.operation = null;
      this.mergeHead = null;
      this.opSubject = null;
      return [{ type: "indexChanged" }, { type: "workTreeChanged", paths: [] }, { type: "refsChanged", total: this.commits.length }];
    }
    if (this.files.some((x) => x.kind === "conflicted")) fail("conflict", "error: Committing is not possible because you have unmerged files.");
    const summary = this.opSubject?.summary ?? (this.mergeHead ? `Merge commit '${this.mergeHead.slice(0, 7)}'` : "Continue");
    for (const x of this.files) x.parts.forEach((p) => (p.staged = true));
    return this.commit(summary, false);
  }

  resolveConflict(path: string, side: ConflictSide): Event[] {
    const f = this.file(path);
    if (f.kind !== "conflicted") fail("badRequest", `${path}: not unmerged`);
    f.kind = "modified";
    if (side === "ours") f.parts = f.parts.slice(0, 1);
    f.parts.forEach((p) => (p.staged = true));
    return [{ type: "indexChanged" }];
  }

  rebase(onto: string): Event[] {
    const ontoSha = this.branches.get(onto) ?? this.remote.get(onto) ?? this.bySha.get(onto)?.sha;
    if (!ontoSha || !this.headSha) fail("notFound", `invalid upstream '${onto}'`);
    const base = this.reach(ontoSha);
    const mine = this.commits.filter((c) => this.reach(this.headSha!).has(c.sha) && !base.has(c.sha) && c.parents.length === 1).reverse();
    let tip = ontoSha;
    for (const c of mine) tip = this.newCommit([tip], c.summary, c.body);
    this.moveHead(tip);
    this.prune();
    this.dirty();
    return [{ type: "refsChanged", total: this.commits.length }];
  }

  createTag(name: string, target: string, message: string | null): Event[] {
    void message;
    if (this.tags.has(name)) fail("gitFailed", `fatal: tag '${name}' already exists`);
    const sha = this.bySha.get(target)?.sha ?? this.branches.get(target) ?? this.headSha;
    if (!sha) fail("notFound", `bad target '${target}'`);
    this.tags.set(name, sha);
    this.dirty();
    return [{ type: "refsChanged", total: this.commits.length }];
  }

  deleteTag(name: string): Event[] {
    if (!this.tags.delete(name)) fail("notFound", `error: tag '${name}' not found.`);
    this.dirty();
    return [{ type: "refsChanged", total: this.commits.length }];
  }

  pushTag(name: string, del: boolean): Event[] {
    if (del) this.remoteTags.delete(name);
    else if (!this.tags.has(name)) fail("notFound", `src refspec ${name} does not match any`);
    else this.remoteTags.add(name);
    return [];
  }

  addRemote(name: string, url: string): Event[] {
    if (this.remoteUrls.has(name)) fail("gitFailed", `error: remote ${name} already exists.`);
    this.remoteUrls.set(name, url);
    return [{ type: "refsChanged", total: this.commits.length }];
  }

  removeRemote(name: string): Event[] {
    if (!this.remoteUrls.delete(name)) fail("notFound", `error: No such remote: '${name}'`);
    for (const k of [...this.remote.keys()]) if (k.startsWith(name + "/")) this.remote.delete(k);
    for (const [b, up] of [...this.upstream]) if (up.startsWith(name + "/")) this.upstream.delete(b);
    this.prune();
    this.dirty();
    return [{ type: "refsChanged", total: this.commits.length }];
  }

  renameRemote(from: string, to: string): Event[] {
    const url = this.remoteUrls.get(from);
    if (url === undefined) fail("notFound", `error: No such remote: '${from}'`);
    this.remoteUrls.delete(from);
    this.remoteUrls.set(to, url);
    for (const [k, v] of [...this.remote]) if (k.startsWith(from + "/")) (this.remote.delete(k), this.remote.set(to + k.slice(from.length), v));
    for (const [b, up] of [...this.upstream]) if (up.startsWith(from + "/")) this.upstream.set(b, to + up.slice(from.length));
    this.dirty();
    return [{ type: "refsChanged", total: this.commits.length }];
  }

  setRemoteUrl(name: string, url: string): Event[] {
    if (!this.remoteUrls.has(name)) fail("notFound", `error: No such remote '${name}'`);
    this.remoteUrls.set(name, url);
    return [{ type: "refsChanged", total: this.commits.length }];
  }

  setGraphOrder(order: GraphOrder): Event[] {
    this.order = order;
    this.dirty();
    return [{ type: "refsChanged", total: this.graph().length }];
  }

  setGraphFilter(hidden: string[], solo: string[]): Event[] {
    this.hidden = hidden;
    this.solo = solo;
    this.dirty();
    return [{ type: "refsChanged", total: this.graph().length }];
  }

  /** Simulates someone editing files on the server. Returns changed paths. */
  externalChange(): string[] {
    const r = this.r;
    const roll = r.next();
    if (roll < 0.45) {
      const existing = this.files.filter((f) => f.kind === "modified" && f.parts.some((p) => p.hunk));
      if (existing.length) {
        const f = r.pick(existing);
        f.parts.push(...makeHunks(f.path, hashStr(f.path) + this.changeSeq++, 1).map((hunk) => ({ hunk, staged: false })));
        return [f.path];
      }
    }
    if (roll < 0.8) {
      const free = PATHS.filter((p) => !this.files.some((f) => f.path === p));
      if (free.length) {
        const p = r.pick(free);
        this.files.push(this.modified(p, r.int(1, 2)));
        return [p];
      }
    }
    const p = `notes/todo-${++this.changeSeq}.md`;
    this.files.push(this.modified(p, 1, "untracked"));
    return [p];
  }
}

/** True when the page's hash carries this flag (`#demo=main&lfsimg`); false outside a browser. */
function hashHas(flag: string): boolean {
  return typeof location !== "undefined" && new RegExp(`[&#]${flag}(&|$)`).test(location.hash);
}

/** `*.log` style pattern → RegExp (only `*` is special). */
function globToRe(pattern: string): RegExp {
  const esc = (t: string) => t.replace(/[.+?^()|[\]{}\$]/g, (ch) => "\\" + ch);
  return new RegExp("^" + pattern.split("*").map(esc).join("[^/]*") + "$");
}
