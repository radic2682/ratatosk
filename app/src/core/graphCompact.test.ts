import { describe, expect, it } from "vitest";
import { arrivingColors, expandCompactPage } from "./graph";
import { compactDowns, layoutRows, type MockCommit } from "../bridge/mock/lanes";
import { MockRepo } from "../bridge/mock/repo";
import type { GraphRow, Segment } from "../protocol";

const s = (from: number, to: number, color: number): Segment => ({ from, to, color });
const row = (lane: number, down: Segment[], bends?: number[]) => ({ lane, down, ...(bends ? { bends } : {}) });

describe("arrivingColors", () => {
  it("lets a straight line win a column a bend also reaches", () => {
    expect(arrivingColors([s(1, 0, 5), s(0, 0, 2), s(3, 3, 7)])).toEqual([2, null, null, 7]);
  });
});

describe("expandCompactPage: hand cases", () => {
  it("adds straight pass-throughs for arriving lines, skipping the dot's lane", () => {
    // Lines arrive at columns 0 (color 3), 1 (dot) and 2 (color 4); the dot goes straight down.
    const [r] = expandCompactPage([3, 9, 4], [row(1, [s(1, 1, 9)])]);
    expect(r.down).toEqual([s(0, 0, 3), s(1, 1, 9), s(2, 2, 4)]);
  });

  it("expands bend runs with the arriving colors, then carries colors to the next row", () => {
    // Dot at 0 ends (no parents); lanes 2..3 shift left by one in one run.
    const out = expandCompactPage(
      [1, null, 6, 7],
      [
        row(0, [], [2, 1, 2]),
        row(1, [s(1, 0, 6)]),
      ],
    );
    expect(out[0].down).toEqual([s(2, 1, 6), s(3, 2, 7)]);
    // Next row: arriving [null, 6, 7]; dot at 1 bends to 0 itself, column 2 passes straight.
    expect(out[1].down).toEqual([s(1, 0, 6), s(2, 2, 7)]);
    expect("bends" in out[0]).toBe(false);
  });

  it("does not duplicate a column already leaving in the compact down", () => {
    // Column 2's line changes color here, so the server kept it in down.
    const [r] = expandCompactPage([0, null, 4], [row(0, [s(0, 0, 0), s(2, 1, 5)])]);
    expect(r.down).toEqual([s(0, 0, 0), s(2, 1, 5)]);
  });

  it("treats an empty laneColors (first page) as no arriving lines", () => {
    const [r] = expandCompactPage([], [row(0, [s(0, 0, 2), s(0, 1, 3)])]);
    expect(r.down).toEqual([s(0, 0, 2), s(0, 1, 3)]);
  });
});

/** Arriving colors at row `i` of a full layout. */
const arrivingAt = (rows: GraphRow[], i: number) => (i === 0 ? [] : arrivingColors(rows[i - 1].down));

function roundTrip(rows: GraphRow[], start: number, end: number) {
  const page = rows.slice(start, end);
  const lc = arrivingAt(rows, start);
  const packed = compactDowns(lc, page.map((r) => r.lane), page.map((r) => r.down));
  expect(packed).not.toBeNull();
  const compact = page.map((r, i) => ({ ...r, down: packed![i].down, bends: packed![i].bends }));
  return { page, expanded: expandCompactPage(lc, compact), compact };
}

/** Small deterministic PRNG (xorshift) for the random histories. */
function rng(seed: number) {
  let x = seed || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return ((x >>> 0) % 1_000_000) / 1_000_000;
  };
}

/** A random history: merges, side branches, octopus merges, roots. Newest first. */
function randomHistory(seed: number, n: number): MockCommit[] {
  const r = rng(seed);
  const shas = Array.from({ length: n }, (_, i) => `c${seed}-${i}`);
  return shas.map((sha, i) => {
    const parents: string[] = [];
    const left = n - i - 1;
    if (left > 0 && r() > 0.03) {
      parents.push(shas[i + 1 + Math.floor(r() * Math.min(3, left))]);
      if (r() < 0.25) parents.push(shas[i + 1 + Math.floor(r() * Math.min(40, left))]);
      if (r() < 0.04) parents.push(shas[i + 1 + Math.floor(r() * Math.min(90, left))]);
    }
    return { sha, parents: [...new Set(parents)], summary: sha, body: "", author: "a", email: "a@example.com", time: 0 };
  });
}

describe("expandCompactPage: property against the mock layout", () => {
  it("rebuilds every page of random histories exactly", () => {
    for (let seed = 1; seed <= 40; seed++) {
      const rows = layoutRows(randomHistory(seed, 300), () => []);
      for (const [start, size] of [
        [0, 300],
        [0, 37],
        [37, 100],
        [150, 64],
        [299, 1],
      ]) {
        const { page, expanded } = roundTrip(rows, start, Math.min(rows.length, start + size));
        expect(expanded.map((r) => r.down)).toEqual(page.map((r) => r.down));
      }
    }
  });

  it("rebuilds the 5,000-commit and 18-lane mock repos page by page, and shrinks them", () => {
    for (const [root, kind] of [
      ["/home/dev/projects/ratatosk", "big"],
      ["/home/dev/projects/octopus", "wide"],
    ] as const) {
      const repo = new MockRepo(root, kind);
      const all = repo.log(0, 1_000_000).rows;
      let full = 0;
      let small = 0;
      for (let off = 0; off < all.length; off += 200) {
        const res = repo.log(off, 200, true);
        expect(res.laneColors).toBeDefined();
        const expanded = expandCompactPage(res.laneColors!, res.rows);
        expect(expanded.map((r) => r.down)).toEqual(all.slice(off, off + 200).map((r) => r.down));
        full += JSON.stringify(all.slice(off, off + 200)).length;
        small += JSON.stringify(res.rows).length;
      }
      expect(small).toBeLessThan(full);
    }
  });
});
