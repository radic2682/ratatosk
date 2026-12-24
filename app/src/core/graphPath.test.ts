import { describe, expect, it } from "vitest";
import { branchPath, type PathRow } from "./graphPath";

const row = (sha: string, lane: number, color: number, parents: string[], down: [number, number][]): PathRow => ({ sha, lane, color, parents, down: down.map(([from, to]) => ({ from, to })) });

// 0  m3 (merge of m2 and t2)   lane 0
// 1  t2                        lane 1
// 2  t1  -> m1                 lane 1
// 3  m2  -> m1                 lane 0
// 4  m1                        lane 0
const rows = [
  row("m3", 0, 0, ["m2", "t2"], [[0, 0], [0, 1]]),
  row("t2", 1, 1, ["t1"], [[0, 0], [1, 1]]),
  row("t1", 1, 1, ["m1"], [[0, 0], [1, 1]]),
  row("m2", 0, 0, ["m1"], [[0, 0], [1, 0]]),
  row("m1", 0, 0, [], []),
];
const at = (d: number) => rows[d];
const path = (start: number, lo = 0, hi = rows.length) => {
  const p = branchPath(at, start);
  p.extend(lo, hi);
  return { nodes: [...p.nodes].sort((a, b) => a - b), bands: [...p.bands].sort((a, b) => a[0] - b[0]).map(([d, s]) => `${d}:${s.from}>${s.to}`) };
};

describe("selected branch path", () => {
  it("follows first parents through lines passing other rows", () => {
    expect(path(0)).toEqual({ nodes: [0, 3, 4], bands: ["0:0>0", "1:0>0", "2:0>0", "3:0>0"] });
  });
  it("goes down a side branch into its fork point and not up into the merge", () => {
    expect(path(2)).toEqual({ nodes: [1, 2, 4], bands: ["1:1>1", "2:1>1", "3:1>0"] });
  });
  it("goes up along the same branch line only", () => {
    // From the fork point: main continues upward, the side branch forking off does not.
    expect(path(4)).toEqual({ nodes: [0, 3, 4], bands: ["0:0>0", "1:0>0", "2:0>0", "3:0>0"] });
  });
  it("stops at the rows asked for and continues when more are asked", () => {
    const p = branchPath(at, 0);
    p.extend(0, 2);
    expect([...p.bands.keys()]).toEqual([0, 1]);
    p.extend(0, 5);
    expect(p.nodes.has(4)).toBe(true);
  });
  it("waits at a row that is not loaded", () => {
    const p = branchPath((d) => (d === 2 ? undefined : rows[d]), 0);
    p.extend(0, 5);
    expect([...p.bands.keys()]).toEqual([0, 1]);
  });
});
