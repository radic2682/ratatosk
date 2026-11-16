// How the chip and graph columns change width while the graph scrolls (no 와리가리).
//
// The fitted widths (`fitColumns`) follow the rows around the view, so on a wide history they
// would change on almost every scroll step. These helpers keep the laid-out widths calm:
//   - at rest the columns fit the rows on screen (fitColumns);
//   - during a scroll gesture nothing narrows: the graph and chip columns only widen, toward the
//     lanes and chips within a screen of the view (so they open before those rows arrive, not
//     while you look at them), into room the message column can spare; so a width never goes
//     back and forth within a gesture;
//   - once scrolling has been idle for SETTLE_MS the columns go to the fitted widths;
//   - every change eases over EASE_MS (none with prefers-reduced-motion).
import { columnBudget } from "./graph";

export { columnBudget };

/** Scroll idle time after which the columns settle to the fitted widths: longer than the pauses
 * between wheel flicks, so stop-and-go scrolling does not narrow and re-widen them each time. */
export const SETTLE_MS = 800;
/** Length of a width change. */
export const EASE_MS = 180;
/** Screens above and below the view whose lanes (and, while scrolling, chips) the columns make room for. */
export const LANE_LOOKAROUND = 1;

export interface ColumnWidths {
  refW: number;
  graphW: number;
}

interface LaneRow {
  lane: number;
  down: readonly { from: number; to: number }[];
}

/** Lane count the given rows need: every dot and every line through them (at least 1). */
export function laneNeed(rows: Iterable<LaneRow | undefined>): number {
  let m = 1;
  for (const r of rows) {
    if (!r) continue;
    m = Math.max(m, r.lane + 1);
    for (const s of r.down) m = Math.max(m, s.from + 1, s.to + 1);
  }
  return m;
}

/** Display rows `[lo, hi)` the columns may grow toward while scrolling: the view plus LANE_LOOKAROUND screens. */
export function laneWindow(first: number, screenRows: number, count: number): [number, number] {
  const extra = Math.ceil(screenRows * LANE_LOOKAROUND);
  return [Math.max(0, first - extra), Math.min(count, first + screenRows + extra)];
}

/**
 * Widths to lay out now. `held` is what is laid out, `next` the fitted widths. At rest the layout
 * follows `next`. While `scrolling` nothing narrows: each column only grows toward `next`, the
 * graph column first (lanes before chips, as in fitColumns), into room the other column and the
 * message column's MSG_MIN leave free. So within one gesture every width moves at most one way.
 */
export function holdColumns(held: ColumnWidths, next: ColumnWidths, o: { scrolling: boolean; budget: number }): ColumnWidths {
  if (!o.scrolling) return { refW: next.refW, graphW: next.graphW };
  const graphW = Math.max(held.graphW, Math.min(next.graphW, o.budget - held.refW));
  const refW = Math.max(held.refW, Math.min(next.refW, o.budget - graphW));
  return { refW, graphW };
}

/** Ease-out cubic: quick start, soft landing. */
export const easeOut = (t: number) => 1 - Math.pow(1 - Math.min(1, Math.max(0, t)), 3);

export interface Tween {
  from: ColumnWidths;
  to: ColumnWidths;
  t0: number;
  dur: number;
}

/** Widths at time `now`, snapped to device pixels so lines and text never sit between pixels. */
export function tweenAt(tw: Tween, now: number, dpr = 1): ColumnWidths {
  const k = tw.dur <= 0 ? 1 : easeOut((now - tw.t0) / tw.dur);
  const px = (a: number, b: number) => (k >= 1 ? b : Math.round((a + (b - a) * k) * dpr) / dpr);
  return { refW: px(tw.from.refW, tw.to.refW), graphW: px(tw.from.graphW, tw.to.graphW) };
}

export const tweenDone = (tw: Tween, now: number) => now - tw.t0 >= tw.dur;
