import { describe, expect, it } from "vitest";
import { CHIP_MIN, chipGroupWidth, clipRadius, columnsFor, connectorSpans, HEAD_GLOW, dotX, edgeShape, fitColumns, GEO, laneX, LEFT_INSET, MSG_MIN, PIN_MARK, refGutter, REF_GUTTER, REF_MAX, setGraphScale, showInitials, refColumnWidth, HEAD_RING, HEAD_RING_MERGE, MERGE_R, NODE_GAP, NODE_R, shade } from "./graph";

describe("graph drawing (style B2)", () => {
  it("picks the elbow side for each kind of lane change", () => {
    expect(edgeShape(1, 1, 1, 1)).toBe("straight");
    // merge edge: leaves the child node sideways to the right, then down
    expect(edgeShape(0, 1, 0, 0)).toBe("top");
    // fork edge: runs down its own lane, then sideways into the parent
    expect(edgeShape(2, 0, 0, 0)).toBe("bottom");
    // a lane shift that touches no node
    expect(edgeShape(3, 2, 0, 0)).toBe("s");
    // next row not loaded yet: a line that doesn't leave a node is assumed to enter one
    expect(edgeShape(2, 1, 0, null)).toBe("bottom");
  });

  it("draws a line joining another line as an elbow into it, never an S-shift", () => {
    // lane 3 joins the straight line in lane 1 between nodes (nodes are in lane 0)
    expect(edgeShape(3, 1, 0, 0, true)).toBe("bottom");
    expect(edgeShape(3, 1, 0, 0, false)).toBe("s");
    // even a line leaving a node converges at the bottom of the band when it joins
    expect(edgeShape(0, 2, 0, 1, true)).toBe("bottom");
  });

  it("cuts holes that clear the node, merge dot and HEAD ring", () => {
    expect(clipRadius(false, false)).toBe(NODE_R + NODE_GAP);
    expect(clipRadius(true, false)).toBe(MERGE_R + NODE_GAP);
    expect(clipRadius(false, true)).toBe(HEAD_RING + HEAD_GLOW);
    expect(clipRadius(true, true)).toBe(HEAD_RING_MERGE + HEAD_GLOW);
  });

  it("breaks a connector where lane lines cross it", () => {
    expect(connectorSpans(0, 100, [], 3)).toEqual([[0, 100]]);
    expect(connectorSpans(0, 100, [60, 20, 20], 3)).toEqual([[0, 17], [23, 57], [63, 100]]);
    // gaps at the ends and past the end
    expect(connectorSpans(10, 50, [11, 49, 80], 3)).toEqual([[14, 46]]);
    // slivers shorter than `min` are left out
    expect(connectorSpans(0, 30, [20], 3, 8)).toEqual([[0, 17]]);
  });

  it("darkens colours for the node gradient", () => {
    expect(shade("#6aa6ff", 18)).toBe("rgb(87 136 209)");
    expect(shade("rgb(100 200 50)", 50)).toBe("rgb(50 100 25)");
    expect(shade("var(--x)", 18)).toBe("var(--x)");
  });
});


describe("adaptive branch-chip column", () => {
  const measure = (s: string) => s.length * 7;
  it("sizes a chip group from its first chip, +N and the connector stub", () => {
    expect(chipGroupWidth([], measure)).toBe(0);
    const one = chipGroupWidth([{ name: "main", kind: "local", color: 0 }], measure);
    const head = chipGroupWidth([{ name: "main", kind: "head", color: 0 }], measure);
    expect(head).toBe(one + 17);
    const more = chipGroupWidth(
      [
        { name: "main", kind: "local", color: 0 },
        { name: "v1", kind: "tag", color: 1 },
      ],
      measure,
    );
    expect(more).toBeGreaterThan(one);
  });
  it("collapses to a gutter without chips and caps long groups", () => {
    expect(refColumnWidth([])).toBe(REF_GUTTER);
    expect(refColumnWidth([0, 0])).toBe(REF_GUTTER);
    expect(refColumnWidth([90, 130])).toBe(130);
    expect(refColumnWidth([900])).toBe(REF_MAX);
    expect(refColumnWidth([900], 160)).toBe(160);
  });
});

describe("graph pane columns", () => {
  const base = { fixed: 140 + 84 + 10, chipNeed: 0, userW: null };
  it("lets the graph take up to 40% of the pane before capping", () => {
    // 1100px pane, 30 lanes needed: capped at 440 (= 20 lanes at 20px apart).
    const f = fitColumns({ ...base, paneW: 1100, laneCount: 30, graphMax: columnsFor(1100).graphMax });
    expect(f.graphW).toBe(440);
    expect(f.clipped).toBe(true);
    expect(Math.floor((f.graphW - GEO.pad * 2) / GEO.lane)).toBeGreaterThanOrEqual(20);
  });
  it("keeps the message column at least MSG_MIN; chips give way first", () => {
    for (const paneW of [700, 900, 1100, 1400]) {
      const f = fitColumns({ ...base, paneW, laneCount: 14, chipNeed: 200, graphMax: columnsFor(paneW).graphMax });
      expect(paneW - base.fixed - f.graphW - f.refW).toBeGreaterThanOrEqual(MSG_MIN);
      // Lanes are never cut for chips: the graph gets its 14 lanes (or its cap) first.
      expect(f.graphW).toBe(Math.max(48, Math.min(GEO.pad * 2 + 14 * GEO.lane, columnsFor(paneW).graphMax, paneW - base.fixed - MSG_MIN - CHIP_MIN)));
      expect(f.refW).toBeGreaterThanOrEqual(CHIP_MIN);
    }
  });
  it("collapses the chip column to the gutter that puts lane 0 at the left inset", () => {
    const f = fitColumns({ ...base, paneW: 1000, laneCount: 3, graphMax: 400 });
    expect(f.refW).toBe(REF_GUTTER);
    expect(f.refW + GEO.pad - GEO.node).toBe(LEFT_INSET);
  });
  it("respects a dragged width but not past the message minimum", () => {
    expect(fitColumns({ ...base, paneW: 1400, laneCount: 3, graphMax: 560, userW: 300 }).graphW).toBe(300);
    const tight = fitColumns({ ...base, paneW: 800, laneCount: 3, graphMax: 320, userW: 600 });
    expect(800 - base.fixed - tight.graphW - tight.refW).toBeGreaterThanOrEqual(MSG_MIN);
  });
  it("pins a dot whose lane is past the edge inside the column", () => {
    expect(dotX(3, 400)).toEqual({ x: laneX(3), pinned: false });
    const p = dotX(30, 200);
    expect(p.pinned).toBe(true);
    expect(p.x + GEO.node + PIN_MARK).toBeLessThanOrEqual(200);
  });
});

describe("graph zoom", () => {
  it("scales the layout together and comes back to the same numbers", () => {
    const base = { ...GEO };
    setGraphScale(1.5);
    expect(GEO.row).toBe(45);
    expect(GEO.lane).toBe(30);
    expect(GEO.node).toBeCloseTo(base.node * 1.5);
    expect(GEO.dim).toBe(base.dim);
    expect(refGutter()).toBeLessThan(REF_GUTTER);
    setGraphScale(0.7);
    expect(GEO.row).toBe(21);
    // The HEAD ring stays inside a small row, and disks too small for initials draw none.
    expect(GEO.ring + HEAD_GLOW * 0.7 * 0.7).toBeLessThanOrEqual(GEO.row / 2 + 0.5);
    expect(showInitials()).toBe(false);
    setGraphScale(0.8);
    expect(GEO.initials).toBeGreaterThanOrEqual(7);
    setGraphScale(1);
    expect(GEO).toEqual(base);
  });
});
