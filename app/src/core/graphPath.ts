// The selected commit's branch in the graph: its first-parent chain, followed through the
// rows' line segments. Built lazily: only as far as the rows being drawn, then kept.

/** What the walk needs from a row; `GraphRow` fits. */
export interface PathRow {
  sha: string;
  lane: number;
  color: number;
  parents: string[];
  down: readonly { from: number; to: number }[];
}

export interface Band {
  from: number;
  to: number;
}

/** A walk never goes farther than this many rows from where it started. */
export const TRACE_LIMIT = 5000;

export interface BranchPath {
  /** Rows whose commit node is on the path. */
  nodes: Set<number>;
  /** Row d → the segment of d's `down` (to row d+1) that is on the path. */
  bands: Map<number, Band>;
  /** Follows the path as far as needed to cover rows `[lo, hi)`. */
  extend(lo: number, hi: number): void;
}

/**
 * Down: the first parents of the commit at row `start`, as far as rows are loaded.
 * Up: children that continue the same branch line (same colour, and this commit is their
 * first parent); branches forking off and merges of this branch are not followed.
 */
export function branchPath(rowAt: (d: number) => PathRow | undefined, start: number): BranchPath {
  const nodes = new Set<number>();
  const bands = new Map<number, Band>();
  const first = rowAt(start);
  if (first) nodes.add(start);

  // The downward frontier: at row `d`, either on a node (col < 0) or on a line in column `col`.
  let d = start;
  let col = -1;
  let downDone = !first;
  // The topmost node reached.
  let top = start;
  let upDone = !first;

  /** Whether the line leaving row `from` by `seg` ends on the commit `sha`. */
  const leadsTo = (from: number, seg: Band, sha: string) => {
    let c = seg.to;
    for (let k = from + 1; k < from + TRACE_LIMIT; k++) {
      const r = rowAt(k);
      if (!r) return false;
      if (r.lane === c) return r.sha === sha;
      const next = r.down.find((s) => s.from === c);
      if (!next) return false;
      c = next.to;
    }
    return false;
  };

  const stepDown = () => {
    const r = rowAt(d);
    if (!r) return false;
    let seg: Band | undefined;
    if (col < 0) {
      const out = r.down.filter((s) => s.from === r.lane);
      const parent = r.parents[0];
      seg = parent === undefined ? undefined : out.length < 2 ? out[0] : (out.find((s) => leadsTo(d, s, parent)) ?? out.find((s) => s.to === r.lane));
    } else seg = r.down.find((s) => s.from === col);
    if (!seg) {
      downDone = true;
      return false;
    }
    bands.set(d, { from: seg.from, to: seg.to });
    d++;
    col = seg.to;
    const next = rowAt(d);
    if (next && next.lane === col) {
      nodes.add(d);
      col = -1;
    }
    return true;
  };

  const stepUp = () => {
    const cur = rowAt(top);
    if (!cur) return false;
    // Columns (at the top of the band below row k) that lead to the current commit, with the
    // segment each one takes; one layer per row walked.
    const layers: Map<number, Band>[] = [];
    let want = new Set([cur.lane]);
    for (let k = top - 1; k >= 0 && top - k <= TRACE_LIMIT; k--) {
      const r = rowAt(k);
      if (!r) return false; // not loaded: try again later
      const layer = new Map<number, Band>();
      let child: Band | null = null;
      for (const s of r.down) {
        if (!want.has(s.to)) continue;
        if (s.from !== r.lane) {
          if (!layer.has(s.from)) layer.set(s.from, s);
        } else if (r.parents[0] === cur.sha && r.color === cur.color) child = s;
      }
      if (child) {
        let seg: Band = child;
        bands.set(k, { from: seg.from, to: seg.to });
        for (let i = layers.length - 1; i >= 0; i--) {
          seg = layers[i].get(seg.to)!;
          bands.set(k + (layers.length - i), { from: seg.from, to: seg.to });
        }
        nodes.add(k);
        top = k;
        return true;
      }
      if (!layer.size) break;
      layers.push(layer);
      want = new Set(layer.keys());
    }
    upDone = true;
    return false;
  };

  return {
    nodes,
    bands,
    extend(lo, hi) {
      // Far off screen there is nothing to show, so don't walk the history to get there.
      if (lo - start > TRACE_LIMIT || start - hi > TRACE_LIMIT) return;
      while (!downDone && d < hi && d - start < TRACE_LIMIT) if (!stepDown()) break;
      while (!upDone && top > lo && start - top < TRACE_LIMIT) if (!stepUp()) break;
    },
  };
}
