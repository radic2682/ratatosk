import { describe, expect, it } from "vitest";
import type { DiffLine, Hunk } from "../protocol";
import { maxLineNo, splitRows } from "./diff";

const L = (kind: DiffLine["kind"], text: string): DiffLine => ({ kind, oldNo: null, newNo: null, text });
const hunk = (lines: DiffLine[]): Hunk => ({ id: "x", complete: true, header: "@@", oldStart: 1, oldLines: 9, newStart: 1, newLines: 12, lines });

describe("splitRows", () => {
  it("pairs removals with the additions after them", () => {
    const rows = splitRows(hunk([L("context", "a"), L("remove", "b"), L("remove", "c"), L("add", "B"), L("context", "d")]));
    expect(rows.map((r) => [r.left?.text ?? null, r.right?.text ?? null])).toEqual([
      ["a", "a"],
      ["b", "B"],
      ["c", null],
      ["d", "d"],
    ]);
  });
  it("puts lone additions on the right", () => {
    const rows = splitRows(hunk([L("add", "x"), L("add", "y")]));
    expect(rows.every((r) => r.left === null && r.right !== null)).toBe(true);
  });
  it("sizes the gutter from hunk ranges", () => {
    expect(maxLineNo([hunk([])])).toBe(13);
  });
});
