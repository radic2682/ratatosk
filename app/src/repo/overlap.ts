// Early conflict warning: files changed on the current branch (since its merge base with each
// teammate's branch, plus uncommitted changes) that are also changed on other remote branches
// not merged into it. Pure parts (tested in overlap.test.ts); useOverlap.ts runs the Compare
// requests.
import type { GraphRow, Refs, Status } from "../protocol";

/** Remote branches compared at most (the most recently updated ones). */
export const MAX_BRANCHES = 30;
/** Compare requests in flight at once. */
export const PARALLEL = 3;

export interface Candidate {
  /** `origin/feature-x` */
  name: string;
  sha: string;
}

export interface Touch {
  branch: string;
  author: string | null;
}

/**
 * Remote branches worth comparing, newest first: every `refs/remotes/*` branch except
 * `<remote>/HEAD`, the current branch's own upstream and branches pointing at HEAD. Recency comes
 * from the loaded graph rows (graph order is newest first); branches not loaded yet go last.
 */
export function candidates(refs: Refs, upstream: string | null, headSha: string | null, rows: GraphRow[], max = MAX_BRANCHES): Candidate[] {
  const order = new Map<string, number>();
  rows.forEach((r, i) => {
    if (!order.has(r.sha)) order.set(r.sha, i);
  });
  const all: Candidate[] = [];
  for (const r of refs.remotes)
    for (const b of r.branches) {
      if (b.name.endsWith("/HEAD") || b.name === upstream || b.sha === headSha) continue;
      all.push({ name: b.name, sha: b.sha });
    }
  const rank = (c: Candidate) => order.get(c.sha) ?? Number.MAX_SAFE_INTEGER;
  return all
    .map((c, i) => ({ c, i }))
    .sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i)
    .slice(0, max)
    .map((x) => x.c);
}

/** Paths with uncommitted changes (both sides of a rename). */
export function ownPaths(status: Status | null): string[] {
  if (!status) return [];
  const out = new Set<string>();
  for (const f of [...status.staged, ...status.unstaged]) {
    out.add(f.path);
    if (f.oldPath) out.add(f.oldPath);
  }
  return [...out];
}

export interface BranchFiles {
  branch: string;
  author: string | null;
  /** Files the branch changed since the merge base. */
  theirs: string[];
  /** Files the current branch changed since the same merge base (committed). */
  mine: string[];
}

/** file → branches that also touch it, for files the user changed (committed or not). */
export function overlaps(own: string[], branches: BranchFiles[]): Map<string, Touch[]> {
  const out = new Map<string, Touch[]>();
  const uncommitted = new Set(own);
  for (const b of branches) {
    if (!b.theirs.length) continue;
    const mine = new Set([...b.mine, ...uncommitted]);
    for (const f of b.theirs) {
      if (!mine.has(f)) continue;
      const list = out.get(f) ?? [];
      if (!list.some((t) => t.branch === b.branch)) list.push({ branch: b.branch, author: b.author });
      out.set(f, list);
    }
  }
  return new Map([...out.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0])));
}

/** Author of a branch tip from the loaded rows, when it is there. */
export function tipAuthor(rows: GraphRow[], sha: string): string | null {
  return rows.find((r) => r.sha === sha)?.author ?? null;
}

/** "origin/feature-x (mina), origin/fix" */
export function touchLabel(t: Touch[]): string {
  return t.map((x) => (x.author ? `${x.branch} (${x.author})` : x.branch)).join(", ");
}
