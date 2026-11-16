import { describe, expect, it } from "vitest";
import { columnBudget, easeOut, holdColumns, laneNeed, laneWindow, LANE_LOOKAROUND, tweenAt, tweenDone, EASE_MS } from "./graphColumns";
import { MSG_MIN } from "./graph";

const row = (lane: number, down: [number, number][] = []) => ({ lane, down: down.map(([from, to]) => ({ from, to })) });

describe("graph column width while scrolling", () => {
  it("counts every dot and every line through the rows; unloaded rows are skipped", () => {
    expect(laneNeed([])).toBe(1);
    expect(laneNeed([row(0), undefined, row(2)])).toBe(3);
    expect(laneNeed([row(0, [[0, 0], [4, 1]])])).toBe(5);
    expect(laneNeed([row(1, [[1, 6]])])).toBe(7);
  });

  it("fits the lanes of the view plus a screen above and below, inside the history", () => {
    expect(LANE_LOOKAROUND).toBe(1);
    expect(laneWindow(100, 30, 10_000)).toEqual([70, 160]);
    expect(laneWindow(5, 30, 10_000)).toEqual([0, 65]);
    expect(laneWindow(9_990, 30, 10_000)).toEqual([9_960, 10_000]);
  });

  it("shares what the pane leaves after the fixed columns and the message column's minimum", () => {
    expect(columnBudget(1200, 300)).toBe(1200 - 300 - MSG_MIN);
    expect(columnBudget(400, 300)).toBe(0);
  });

  it("follows the fit at rest, narrower or wider", () => {
    const held = { refW: 140, graphW: 200 };
    expect(holdColumns(held, { refW: 4, graphW: 120 }, { scrolling: false, budget: 600 })).toEqual({ refW: 4, graphW: 120 });
    expect(holdColumns(held, { refW: 160, graphW: 260 }, { scrolling: false, budget: 600 })).toEqual({ refW: 160, graphW: 260 });
  });

  it("never narrows a column while scrolling", () => {
    const held = { refW: 140, graphW: 200 };
    expect(holdColumns(held, { refW: 4, graphW: 92 }, { scrolling: true, budget: 600 })).toEqual(held);
  });

  it("widens while scrolling, the graph column first, within the budget", () => {
    // Room for both.
    expect(holdColumns({ refW: 40, graphW: 100 }, { refW: 120, graphW: 220 }, { scrolling: true, budget: 600 })).toEqual({ refW: 120, graphW: 220 });
    // Tight: lanes take the room first, chips get what is left, nothing shrinks.
    expect(holdColumns({ refW: 60, graphW: 100 }, { refW: 160, graphW: 300 }, { scrolling: true, budget: 380 })).toEqual({ refW: 80, graphW: 300 });
    // The held chip column already uses the room: the graph column can't grow into it.
    expect(holdColumns({ refW: 200, graphW: 100 }, { refW: 4, graphW: 300 }, { scrolling: true, budget: 340 })).toEqual({ refW: 200, graphW: 140 });
  });

  it("goes only one way over a whole gesture of changing fits", () => {
    // Fits as wide and narrow parts of history and rows with chips scroll by.
    const fits = [
      { refW: 4, graphW: 92 },
      { refW: 130, graphW: 112 },
      { refW: 4, graphW: 172 },
      { refW: 60, graphW: 132 },
      { refW: 4, graphW: 232 },
      { refW: 4, graphW: 92 },
    ];
    let held = { refW: 4, graphW: 92 };
    const seen = [held];
    for (const f of fits) {
      held = holdColumns(held, f, { scrolling: true, budget: 500 });
      seen.push(held);
    }
    for (let i = 1; i < seen.length; i++) {
      expect(seen[i].refW).toBeGreaterThanOrEqual(seen[i - 1].refW);
      expect(seen[i].graphW).toBeGreaterThanOrEqual(seen[i - 1].graphW);
      expect(seen[i].refW + seen[i].graphW).toBeLessThanOrEqual(500);
    }
    expect(held).toEqual({ refW: 130, graphW: 232 });
    // Idle: settles to the last fit.
    expect(holdColumns(held, fits[fits.length - 1], { scrolling: false, budget: 500 })).toEqual({ refW: 4, graphW: 92 });
  });

  it("is idempotent, so a repeated render lays out the same widths", () => {
    const held = { refW: 60, graphW: 100 };
    const next = { refW: 160, graphW: 300 };
    const once = holdColumns(held, next, { scrolling: true, budget: 380 });
    expect(holdColumns(once, next, { scrolling: true, budget: 380 })).toEqual(once);
  });
});

describe("graph column easing", () => {
  it("eases out from 0 to 1 and clamps outside", () => {
    expect(easeOut(0)).toBe(0);
    expect(easeOut(1)).toBe(1);
    expect(easeOut(-1)).toBe(0);
    expect(easeOut(2)).toBe(1);
    expect(easeOut(0.5)).toBeCloseTo(0.875);
    expect(easeOut(0.25)).toBeGreaterThan(0.25);
  });

  it("moves between the widths in EASE_MS, on device pixels, ending exactly on the target", () => {
    expect(EASE_MS).toBeGreaterThanOrEqual(150);
    expect(EASE_MS).toBeLessThanOrEqual(200);
    const tw = { from: { refW: 140, graphW: 112 }, to: { refW: 4, graphW: 112 }, t0: 1000, dur: EASE_MS };
    expect(tweenAt(tw, 1000, 2)).toEqual({ refW: 140, graphW: 112 });
    const mid = tweenAt(tw, 1000 + EASE_MS / 2, 2);
    expect(mid.refW).toBeLessThan(140);
    expect(mid.refW).toBeGreaterThan(4);
    expect((mid.refW * 2) % 1).toBe(0);
    expect(mid.graphW).toBe(112);
    expect(tweenAt(tw, 1000 + EASE_MS, 2)).toEqual(tw.to);
    expect(tweenAt(tw, 5000, 2)).toEqual(tw.to);
    expect(tweenDone(tw, 1000 + EASE_MS - 1)).toBe(false);
    expect(tweenDone(tw, 1000 + EASE_MS)).toBe(true);
  });

  it("each frame moves the same way: no overshoot, no step back", () => {
    const tw = { from: { refW: 4, graphW: 92 }, to: { refW: 130, graphW: 232 }, t0: 0, dur: EASE_MS };
    let prev = tw.from;
    for (let t = 0; t <= EASE_MS + 16; t += 16) {
      const w = tweenAt(tw, t, 1.5);
      expect(w.refW).toBeGreaterThanOrEqual(prev.refW);
      expect(w.graphW).toBeGreaterThanOrEqual(prev.graphW);
      expect(w.refW).toBeLessThanOrEqual(130);
      prev = w;
    }
    expect(prev).toEqual(tw.to);
  });

  it("a zero-length tween (reduced motion) lands at once", () => {
    const tw = { from: { refW: 4, graphW: 92 }, to: { refW: 130, graphW: 232 }, t0: 0, dur: 0 };
    expect(tweenAt(tw, 0)).toEqual(tw.to);
  });
});
