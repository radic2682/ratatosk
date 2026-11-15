import { describe, expect, it } from "vitest";
import { chipDrops, insertIndex, meldPlan, moveRange, refuseReason, reorderPlan, zoneAt, type DndRow } from "./dnd";

const row = (sha: string, parents: string[], refs: DndRow["refs"] = []): DndRow => ({ sha, short: sha, summary: sha, parents, refs });

// Display rows: 0 = HEAD (d), then c, b, a (pushed, origin/main), root.
const linear = [row("d", ["c"], [{ name: "main", kind: "head" }]), row("c", ["b"]), row("b", ["a"]), row("a", ["r"], [{ name: "origin/main", kind: "remote" }]), row("r", [])];
const get = (rows: DndRow[]) => (i: number) => rows[i];

describe("graph drag: movable range", () => {
  it("takes the unpushed first-parent run under HEAD", () => {
    expect(moveRange(get(linear), 0, 3)).toEqual({ start: 0, shas: ["d", "c", "b"], onto: "a", stop: "pushed" });
  });
  it("without an upstream, stops at a commit a remote branch points to", () => {
    expect(moveRange(get(linear), 0, null)).toEqual({ start: 0, shas: ["d", "c", "b"], onto: "a", stop: "pushed" });
  });
  it("stops at a merge", () => {
    const rows = [row("d", ["m"]), row("m", ["c", "x"]), row("c", ["b"])];
    expect(moveRange(get(rows), 0, 5)).toMatchObject({ shas: ["d"], onto: "m", stop: "merge" });
  });
  it("stops when another line's commit sits between a commit and its parent", () => {
    const rows = [row("d", ["c"]), row("x", ["c"]), row("c", ["b"])];
    expect(moveRange(get(rows), 0, 5)).toMatchObject({ shas: ["d"], onto: "c" });
  });
  it("never includes the root commit", () => {
    const rows = [row("b", ["a"]), row("a", [])];
    expect(moveRange(get(rows), 0, 5)).toMatchObject({ shas: ["b"], onto: "a", stop: "root" });
  });
  it("starts below the work-in-progress row and is null when detached", () => {
    expect(moveRange(get([row("wip", []), ...linear]), 1, 2)?.shas).toEqual(["d", "c"]);
    expect(moveRange(get(linear), null, 3)).toBeNull();
  });
  it("says why a row can't move", () => {
    const r = moveRange(get(linear), 0, 3);
    expect(refuseReason(r, 1, linear[1])).toBeNull();
    expect(refuseReason(r, 3, linear[3])).toBe("pushed");
    expect(refuseReason({ start: 0, shas: ["d"], onto: "c", stop: "gap" }, 0, { parents: ["c"] })).toBe("other");
    expect(refuseReason(null, 2, { parents: ["a", "b"] })).toBe("merge");
  });
});

describe("graph drag: drop position", () => {
  it("splits a row into before / onto / after", () => {
    expect(zoneAt(2, 28)).toBe("before");
    expect(zoneAt(14, 28)).toBe("onto");
    expect(zoneAt(26, 28)).toBe("after");
    expect(zoneAt(13, 28, false)).toBe("before");
    expect(zoneAt(15, 28, false)).toBe("after");
  });
  it("maps a drop to the new index and ignores no-op drops", () => {
    expect(insertIndex(0, 2, "after")).toBe(2);
    expect(insertIndex(2, 0, "before")).toBe(0);
    expect(insertIndex(1, 1, "before")).toBeNull();
    expect(insertIndex(1, 0, "after")).toBeNull();
    expect(insertIndex(1, 2, "before")).toBeNull();
  });
});

describe("graph drag: rebase plans", () => {
  const range = moveRange(get(linear), 0, 3)!;
  it("reorders from the deepest changed commit up, oldest first", () => {
    // Move HEAD (d) under c: only c and d are rewritten, from b.
    expect(reorderPlan(range, 0, 1)).toEqual({ onto: "b", count: 2, steps: [{ sha: "d", action: "pick" }, { sha: "c", action: "pick" }] });
    // Move b to the top: everything from the range base.
    expect(reorderPlan(range, 2, 0)).toEqual({ onto: "a", count: 3, steps: [{ sha: "c", action: "pick" }, { sha: "d", action: "pick" }, { sha: "b", action: "pick" }] });
    expect(reorderPlan(range, 1, 1)).toBeNull();
  });
  it("puts a squashed commit right after its target", () => {
    // d into b: b, d (squash), c.
    expect(meldPlan(range, 0, 2, "squash")).toEqual({
      onto: "a",
      count: 3,
      steps: [
        { sha: "b", action: "pick" },
        { sha: "d", action: "squash" },
        { sha: "c", action: "pick" },
      ],
    });
    // b into d (older into newer): c, d, b (fixup).
    expect(meldPlan(range, 2, 0, "fixup")?.steps).toEqual([
      { sha: "c", action: "pick" },
      { sha: "d", action: "pick" },
      { sha: "b", action: "fixup" },
    ]);
    // Neighbours: c into b keeps d where it is.
    expect(meldPlan(range, 1, 2, "fixup")?.steps).toEqual([
      { sha: "b", action: "pick" },
      { sha: "c", action: "fixup" },
      { sha: "d", action: "pick" },
    ]);
  });
});

describe("graph drag: branch chips", () => {
  const onRow = (sha: string) => ({ branch: null, sha });
  it("offers Merge and Rebase on another branch, switching first when needed", () => {
    expect(chipDrops("feature", "f1", "main", { branch: { name: "main", remote: false }, sha: "m1" })).toEqual([
      { kind: "merge", source: "feature", into: "main", checkout: false },
      { kind: "rebase", source: "feature", onto: "main", checkout: true },
    ]);
    expect(chipDrops("main", "m1", "main", { branch: { name: "feature", remote: false }, sha: "f1" })).toEqual([
      { kind: "merge", source: "main", into: "feature", checkout: true },
      { kind: "rebase", source: "main", onto: "feature", checkout: false },
    ]);
  });
  it("only rebases onto a remote branch and ignores a drop on itself", () => {
    expect(chipDrops("main", "m1", "main", { branch: { name: "origin/main", remote: true }, sha: "o1" })).toEqual([{ kind: "rebase", source: "main", onto: "origin/main", checkout: false }]);
    expect(chipDrops("main", "m1", "main", { branch: { name: "main", remote: false }, sha: "m1" })).toEqual([]);
  });
  it("on a commit: Reset (checked-out branch only) and a new branch", () => {
    expect(chipDrops("main", "m1", "main", onRow("x"))).toEqual([
      { kind: "reset", branch: "main", sha: "x", disabled: false },
      { kind: "branch", sha: "x" },
    ]);
    expect(chipDrops("feature", "f1", "main", onRow("x"))[0]).toMatchObject({ kind: "reset", disabled: true });
    expect(chipDrops("main", "m1", "main", onRow("m1"))).toEqual([{ kind: "branch", sha: "m1" }]);
  });
});
