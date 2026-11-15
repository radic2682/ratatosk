import { describe, expect, it } from "vitest";
import { chipGroupWidth, clipRadius, edgeShape, REF_GUTTER, REF_MAX, refColumnWidth, HEAD_RING, HEAD_RING_MERGE, MERGE_R, NODE_GAP, NODE_R, shade } from "./graph";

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
    expect(clipRadius(false, true)).toBe(HEAD_RING + 1);
    expect(clipRadius(true, true)).toBe(HEAD_RING_MERGE + 1);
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
