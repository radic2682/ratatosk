// Lane layout for the mock: a straight port of crates/server/src/graph.rs
// (step / dot_lane / down_of / pick_color) so screenshots and the renderer see
// exactly what the real server sends. Colors follow branch names: a line that
// starts at a branch tip is seeded by the branch name (`origin/x` and `x`
// share one), otherwise by the commit id.
import type { GraphRow, RefLabel, Segment } from "../../protocol";

export const PALETTE_SIZE = 8;

export interface MockCommit {
  sha: string;
  parents: string[];
  summary: string;
  body: string;
  author: string;
  email: string;
  time: number;
}

interface Lane {
  target: number;
  born: number;
  color: number;
  firstParent: boolean;
}
type Lanes = (Lane | null)[];
type Redirect = [number, number, number];

const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK = (1n << 64n) - 1n;

/** FNV-1a 64-bit, same as the server's `stable_hash`; returns value mod 8. */
export function seedOf(text: string): number {
  let h = FNV_OFFSET;
  for (const b of new TextEncoder().encode(text)) {
    h ^= BigInt(b);
    h = (h * FNV_PRIME) & MASK;
  }
  return Number(h % BigInt(PALETTE_SIZE));
}

function pickColor(base: number, lanes: Lanes, slot: number, alsoAvoid: number | null): number {
  const colorAt = (i: number) => lanes[i]?.color;
  const near = (c: number) => c === alsoAvoid || (slot > 0 && colorAt(slot - 1) === c) || colorAt(slot + 1) === c;
  for (let i = 0; i < PALETTE_SIZE; i++) {
    const c = (base + i) % PALETTE_SIZE;
    if (!near(c)) return c;
  }
  return base;
}

function freeSlot(lanes: Lanes): number {
  const i = lanes.indexOf(null);
  if (i >= 0) return i;
  lanes.push(null);
  return lanes.length - 1;
}

function dotLane(lanes: Lanes, r: number): [number, boolean] {
  let any: number | null = null;
  for (let k = 0; k < lanes.length; k++) {
    const l = lanes[k];
    if (l && l.target === r) {
      if (l.firstParent) return [k, true];
      if (any === null) any = k;
    }
  }
  if (any !== null) return [any, true];
  const free = lanes.indexOf(null);
  return [free >= 0 ? free : lanes.length, false];
}

function step(lanes: Lanes, row: number, parents: number[], seed: (r: number) => number, redirects: Redirect[]): [number, number] {
  const [cl, existing] = dotLane(lanes, row);
  if (cl === lanes.length) lanes.push(null);
  const here = lanes[cl];
  const color = existing && here ? here.color : pickColor(seed(row), lanes, cl, null);
  for (let k = 0; k < lanes.length; k++) if (lanes[k]?.target === row) lanes[k] = null;
  const heading = (p: number) => lanes.findIndex((l) => l?.target === p);
  parents.forEach((p, i) => {
    if (parents.slice(0, i).includes(p)) return;
    const fresh: Lane = { target: p, born: row, color, firstParent: true };
    const k = heading(p);
    if (i === 0 && k < 0) lanes[cl] = fresh;
    else if (i === 0 && k > cl) {
      const old = lanes[k]!;
      lanes[k] = null;
      redirects.push([k, cl, old.color]);
      lanes[cl] = fresh;
    } else if (k >= 0) {
      /* joins the lane already heading there */
    } else {
      const s = freeSlot(lanes);
      lanes[s] = { target: p, born: row, color: pickColor(seed(p), lanes, s, color), firstParent: false };
    }
  });
  while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
  return [cl, color];
}

function downOf(lanes: Lanes, r: number, cl: number, parents: number[], redirects: Redirect[], nextDot: number | null): Segment[] {
  const segs: Redirect[] = [...redirects];
  lanes.forEach((l, k) => {
    if (!l) return;
    segs.push(l.born < r ? [k, k, l.color] : [cl, k, l.color]);
  });
  parents.forEach((p, i) => {
    if (parents.slice(0, i).includes(p)) return;
    const k = lanes.findIndex((l) => l?.target === p);
    if (k >= 0 && lanes[k]!.born < r) segs.push([cl, k, lanes[k]!.color]);
  });
  const out = segs.map(([from, slot, color]) => ({
    from,
    to: nextDot !== null && lanes[slot]?.target === r + 1 ? nextDot : slot,
    color,
  }));
  out.sort((a, b) => a.to - b.to || a.from - b.from);
  return out;
}

/**
 * `commits` newest first, topologically ordered. `seedName(sha)` returns the
 * branch name that seeds a line starting there (null → commit id).
 */
export function layoutRows(
  commits: MockCommit[],
  labelsFor: (sha: string, color: number) => RefLabel[],
  seedName: (sha: string) => string | null = () => null,
): GraphRow[] {
  const rowOf = new Map(commits.map((c, i) => [c.sha, i]));
  const parentRows = commits.map((c) => c.parents.map((p) => rowOf.get(p)).filter((x): x is number => x !== undefined));
  const seeds = commits.map((c) => seedOf(seedName(c.sha) ?? c.sha));
  const seed = (r: number) => seeds[r];
  const lanes: Lanes = [];
  const rows: GraphRow[] = [];
  for (let row = 0; row < commits.length; row++) {
    const redirects: Redirect[] = [];
    const [cl, color] = step(lanes, row, parentRows[row], seed, redirects);
    const next = row + 1 < commits.length ? dotLane(lanes, row + 1)[0] : null;
    const c = commits[row];
    rows.push({
      sha: c.sha,
      short: c.sha.slice(0, 7),
      parents: c.parents,
      summary: c.summary,
      author: c.author,
      email: c.email,
      time: c.time,
      lane: cl,
      color,
      down: downOf(lanes, row, cl, parentRows[row], redirects, next),
      refs: labelsFor(c.sha, color),
    });
  }
  return rows;
}
