// Drag and drop in the graph (pure, tested): which commits may be reordered,
// where a drop lands, and the rebase plans and menu choices a drop turns into.
import type { RebaseAction } from "../protocol";

export interface DndRow {
  sha: string;
  short: string;
  summary: string;
  parents: string[];
  refs: { name: string; kind: "head" | "local" | "remote" | "tag" }[];
}

/** Why the movable range ends where it does (also why a row outside it can't move). */
export type RangeStop = "merge" | "pushed" | "gap" | "root";

/**
 * The current branch's unpushed, linear commits: display rows `start..start+shas.length-1`,
 * newest first, each the first parent of the row above. `onto` is the parent of the oldest
 * (the base a rebase of the range starts from).
 */
export interface MoveRange {
  start: number;
  shas: string[];
  onto: string;
  stop: RangeStop;
}

/**
 * Walks down from the HEAD row while each next row is the first parent of the one above.
 * `ahead`: commits not on the upstream (null when the branch has none: then a commit with
 * a remote branch on it counts as pushed). Stops at merges, pushed commits, a gap in the
 * display (another line's commit in between, or rows not loaded yet) and the root commit.
 */
export function moveRange(get: (i: number) => DndRow | undefined, headRow: number | null, ahead: number | null, limit = 200): MoveRange | null {
  if (headRow === null) return null;
  const shas: string[] = [];
  let stop: RangeStop = "gap";
  let onto = "";
  for (let i = headRow; shas.length < limit; i++) {
    const r = get(i);
    if (!r) break;
    if (r.parents.length > 1) {
      stop = "merge";
      break;
    }
    if (ahead !== null ? shas.length >= ahead : r.refs.some((x) => x.kind === "remote")) {
      stop = "pushed";
      break;
    }
    if (r.parents.length === 0) {
      // The root commit has no base to rebase onto.
      stop = "root";
      break;
    }
    shas.push(r.sha);
    onto = r.parents[0];
    // The parent must be the next row (another line's commit in between, or not loaded: stop).
    const next = get(i + 1);
    if (!next || next.sha !== r.parents[0]) break;
  }
  return { start: headRow, shas, onto, stop };
}

export const inRange = (range: MoveRange | null, d: number) => !!range && d >= range.start && d < range.start + range.shas.length;

/** Where the pointer is on a row: the top/bottom quarter inserts, the middle drops onto it. */
export type Zone = "before" | "onto" | "after";
export function zoneAt(offsetY: number, rowH: number, allowOnto = true): Zone {
  const f = offsetY / rowH;
  if (!allowOnto) return f < 0.5 ? "before" : "after";
  return f < 0.28 ? "before" : f > 0.72 ? "after" : "onto";
}

/**
 * Index in the range (newest first) a commit would end up at when dropped `zone` of row
 * `target`, or null when nothing changes.
 */
export function insertIndex(from: number, target: number, zone: "before" | "after"): number | null {
  let to = zone === "before" ? target : target + 1;
  if (to > from) to -= 1;
  return to === from ? null : to;
}

/** Display y (in rows, from the range start) of the insertion line for a drop. */
export const lineSlot = (target: number, zone: "before" | "after") => (zone === "before" ? target : target + 1);

export interface PlannedStep {
  sha: string;
  action: RebaseAction;
}

/** The range commits from index `deepest` (newest first) up to HEAD, as rebase steps oldest first. */
function stepsFrom(order: string[], deepest: number, action: (sha: string) => RebaseAction = () => "pick"): PlannedStep[] {
  return order
    .slice(0, deepest + 1)
    .reverse()
    .map((sha) => ({ sha, action: action(sha) }));
}

export interface DropPlan {
  /** Base for RebaseInteractive: the parent of the oldest commit that changes. */
  onto: string;
  steps: PlannedStep[];
  /** Commits the rebase rewrites (the summary count). */
  count: number;
}

/** Moves range commit `from` to index `to` (both newest first). */
export function reorderPlan(range: MoveRange, from: number, to: number): DropPlan | null {
  if (from === to || from < 0 || to < 0 || from >= range.shas.length || to >= range.shas.length) return null;
  const order = range.shas.slice();
  const [sha] = order.splice(from, 1);
  order.splice(to, 0, sha);
  const deepest = Math.max(from, to);
  return { onto: baseOf(range, deepest), steps: stepsFrom(order, deepest), count: deepest + 1 };
}

/** Melds range commit `from` into `into` (squash keeps both messages, fixup only the target's). */
export function meldPlan(range: MoveRange, from: number, into: number, action: "squash" | "fixup"): DropPlan | null {
  if (from === into || from < 0 || into < 0 || from >= range.shas.length || into >= range.shas.length) return null;
  const order = range.shas.slice();
  const sha = order[from];
  order.splice(from, 1);
  // Newest first, "right after the target" in todo order is right above it here.
  const at = order.indexOf(range.shas[into]);
  order.splice(at, 0, sha);
  const deepest = Math.max(from, into);
  return { onto: baseOf(range, deepest), steps: stepsFrom(order, deepest, (s) => (s === sha ? action : "pick")), count: deepest + 1 };
}

/** Parent of range commit `i`: the next range commit, or the range's own base for the last one. */
const baseOf = (range: MoveRange, i: number) => (i + 1 < range.shas.length ? range.shas[i + 1] : range.onto);

/** What dropping a branch chip somewhere offers. */
export type ChipDrop =
  | { kind: "merge"; source: string; into: string; checkout: boolean }
  | { kind: "rebase"; source: string; onto: string; checkout: boolean }
  | { kind: "reset"; branch: string; sha: string; disabled: boolean }
  | { kind: "branch"; sha: string };

export interface ChipTarget {
  /** A branch chip (local or remote), or null when dropped on a row (commit). */
  branch: { name: string; remote: boolean } | null;
  sha: string;
}

/**
 * Menu choices for dropping local branch `source` on a chip or a row. `head` is the checked-out
 * branch (null when detached). Merge and Rebase run on HEAD, so the branch that changes is
 * switched to first when it isn't checked out (`checkout`). A remote branch can't be merged
 * into. Reset moves only the checked-out branch.
 */
export function chipDrops(source: string, sourceSha: string, head: string | null, target: ChipTarget): ChipDrop[] {
  if (target.branch) {
    const b = target.branch;
    if (b.name === source) return [];
    const out: ChipDrop[] = [];
    if (!b.remote) out.push({ kind: "merge", source, into: b.name, checkout: b.name !== head });
    out.push({ kind: "rebase", source, onto: b.name, checkout: source !== head });
    return out;
  }
  if (target.sha === sourceSha) return [{ kind: "branch", sha: target.sha }];
  return [
    { kind: "reset", branch: source, sha: target.sha, disabled: source !== head },
    { kind: "branch", sha: target.sha },
  ];
}

/** Why row `d` can't be dragged to reorder (null: it can). */
export function refuseReason(range: MoveRange | null, d: number, row: Pick<DndRow, "parents">): "merge" | "pushed" | "other" | null {
  if (inRange(range, d) && range!.shas.length > 1) return null;
  if (row.parents.length > 1) return "merge";
  if (range && range.stop === "pushed" && d >= range.start + range.shas.length) return "pushed";
  return "other";
}
