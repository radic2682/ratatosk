// In-memory fake repository for the mock bridge. Mutations change state and
// return the events the real server's watcher would send.
import type {
  Branch,
  ChangeKind,
  CommitDetail,
  DiffTarget,
  Event,
  FileChange,
  FileDiff,
  GraphRow,
  Hunk,
  RefLabel,
  Refs,
  RepoInfo,
  RpcError,
  Status,
} from "../../protocol";
import { AUTHORS, commitMessage, countHunks, FEATURE_NAMES, hashStr, makeHunks, PATHS, rng, type Rng } from "./data";
import { layoutRows, type MockCommit } from "./lanes";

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
  watchMode = "inotify";
  private rows: GraphRow[] | null = null;
  private r: Rng;
  private clock: number;
  private fetchedOnce = false;
  private changeSeq = 0;

  constructor(root: string, kind: RepoKind) {
    this.root = root;
    this.name = root.split("/").filter(Boolean).pop() ?? root;
    this.r = rng(hashStr(root));
    this.clock = Math.floor(Date.now() / 1000) - 60;
    switch (kind) {
      case "big":
        this.generate(5000, "feature/graph-canvas");
        this.seedWorkTree(true);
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
      { message: "WIP on main: 실험용 레인 간격", sha: r.sha(), files: [this.modified("src/graph/lanes.ts", 2)] },
      { message: "On fix/ssh-otp: 작업 중", sha: r.sha(), files: [this.modified("app/src-tauri/src/ssh.rs", 1)] },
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
    }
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
        this.commits,
        (sha, color) => (labels.get(sha) ?? []).sort((a, b) => order[a.kind] - order[b.kind]).map((l) => ({ ...l, color })),
        (sha) => seedName.get(sha) ?? null,
      );
    }
    return this.rows;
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
      commitCount: this.commits.length,
      fileCount: this.commits.length ? 1834 : 0,
      watchMode: this.watchMode,
    };
  }

  log(offset: number, limit: number) {
    const rows = this.graph();
    return { total: rows.length, offset, rows: rows.slice(offset, offset + limit) };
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
      remotes: this.remote.size ? [{ name: "origin", url: `git@git.example.com:team/${this.name}.git`, branches: remoteBranches }] : [],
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
      return { path: f.path, oldPath: f.oldPath, kind, added: binary ? null : n.added, removed: binary ? null : n.removed };
    };
    return {
      branch: this.headBranch,
      upstream: up,
      ...ab,
      staged: this.files.filter((f) => f.parts.some((p) => p.staged)).map((f) => change(f, true)),
      unstaged: this.files.filter((f) => f.parts.some((p) => !p.staged)).map((f) => change(f, false)),
      operation: this.operation,
    };
  }

  private file(path: string): WFile {
    const f = this.files.find((f) => f.path === path);
    if (!f) fail("notFound", `pathspec '${path}' did not match any files`);
    return f;
  }

  diff(target: DiffTarget, path: string): FileDiff {
    if (target.type === "commit") return this.commitDiff(target.sha, path);
    const f = this.file(path);
    const parts = f.parts.filter((p) => p.staged === (target.type === "staged"));
    const binary = parts.some((p) => !p.hunk);
    return {
      path,
      oldPath: f.oldPath,
      binary,
      truncated: !!f.truncated,
      hunks: binary ? [] : parts.map((p) => p.hunk!),
    };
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

  private commitDiff(sha: string, path: string): FileDiff {
    const fc = this.commitFiles(sha).find((f) => f.path === path);
    if (!fc) fail("notFound", `${path}: not in ${sha.slice(0, 7)}`);
    if (fc.added === null) return { path, oldPath: null, binary: true, truncated: false, hunks: [] };
    if (fc.kind === "renamed") return { path, oldPath: fc.oldPath, binary: false, truncated: false, hunks: makeHunks(path, 3, 1, { size: 2 }) };
    return { path, oldPath: null, binary: false, truncated: false, hunks: this.commitHunks(sha, path, fc.kind) };
  }

  commitDetail(sha: string): CommitDetail {
    const c = this.bySha.get(sha) ?? [...this.bySha.values()].find((c) => c.sha.startsWith(sha));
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

  stageHunk(path: string, hunk: number, reverse: boolean): Event[] {
    const f = this.file(path);
    if (f.kind === "conflicted") fail("conflict", `${path}: 충돌을 먼저 풀어야 합니다`);
    const list = f.parts.filter((p) => p.staged === reverse && p.hunk);
    const part = list[hunk];
    if (!part) fail("badRequest", `hunk ${hunk} out of range`);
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

  private moveHead(sha: string) {
    this.headSha = sha;
    if (this.headBranch) this.branches.set(this.headBranch, sha);
    this.dirty();
  }

  commit(message: string, amend: boolean): Event[] {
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
    }
    const sha = this.newCommit(parents, summary, body);
    if (this.headBranch && !this.branches.has(this.headBranch)) this.branches.set(this.headBranch, sha);
    this.moveHead(sha);
    for (const f of this.files) {
      f.parts = f.parts.filter((p) => !p.staged);
      if (f.parts.length && (f.kind === "untracked" || f.kind === "added")) f.kind = "modified";
    }
    this.files = this.files.filter((f) => f.parts.length);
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
    } else fail("gitFailed", `error: pathspec '${branch}' did not match any file(s) known to git`);
    this.dirty();
    return [{ type: "refsChanged", total: this.commits.length }, { type: "workTreeChanged", paths: [] }];
  }

  createBranch(name: string, start: string | null, checkout: boolean): Event[] {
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

  merge(branch: string): Event[] {
    const sha = this.branches.get(branch) ?? this.remote.get(branch);
    if (!sha || !this.headSha) fail("notFound", `merge: ${branch} - not something we can merge`);
    if (this.reach(this.headSha).has(sha)) return [];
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

  fetch(): Event[] {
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

  pull(): Event[] {
    if (!this.headBranch) fail("gitFailed", "You are not currently on a branch.\nPlease specify which branch you want to merge with.");
    const up = this.upstream.get(this.headBranch);
    const upSha = up && this.remote.get(up);
    if (!upSha) fail("gitFailed", "There is no tracking information for the current branch.");
    const ab = this.aheadBehind(this.headSha!, upSha);
    if (!ab.behind) return [];
    if (!ab.ahead) this.moveHead(upSha);
    else this.moveHead(this.newCommit([this.headSha!, upSha], `Merge branch '${up.replace(/^origin\//, "")}' of git.example.com:team/${this.name}`, ""));
    return [{ type: "refsChanged", total: this.commits.length }, { type: "workTreeChanged", paths: [] }];
  }

  push(force: boolean, setUpstream: boolean): Event[] {
    if (!this.headBranch || !this.headSha) fail("gitFailed", "fatal: You are not currently on a branch.");
    let up = this.upstream.get(this.headBranch);
    if (!up) {
      if (!setUpstream) fail("gitFailed", `fatal: The current branch ${this.headBranch} has no upstream branch.`);
      up = `origin/${this.headBranch}`;
      this.upstream.set(this.headBranch, up);
    }
    const upSha = this.remote.get(up);
    if (upSha && !force && this.aheadBehind(this.headSha, upSha).behind)
      fail(
        "gitFailed",
        `To git.example.com:team/${this.name}.git\n ! [rejected]        ${this.headBranch} -> ${this.headBranch} (non-fast-forward)\nerror: failed to push some refs to 'git.example.com:team/${this.name}.git'\nhint: Updates were rejected because the tip of your current branch is behind\nhint: its remote counterpart. Pull first, then push again.`,
      );
    this.remote.set(up, this.headSha);
    this.dirty();
    return [{ type: "refsChanged", total: this.commits.length }];
  }

  stashSave(message: string | null, includeUntracked: boolean): Event[] {
    const take = this.files.filter((f) => includeUntracked || f.kind !== "untracked");
    if (!take.length) fail("gitFailed", "No local changes to save");
    this.files = this.files.filter((f) => !take.includes(f));
    this.stashes.unshift({ message: `On ${this.headBranch ?? "(no branch)"}: ${message ?? "작업 중"}`, sha: this.r.sha(), files: take });
    return [{ type: "refsChanged", total: this.commits.length }, { type: "workTreeChanged", paths: take.map((f) => f.path) }, { type: "indexChanged" }];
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
