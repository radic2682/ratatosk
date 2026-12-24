import { describe, expect, it } from "vitest";
import type { BisectState } from "../protocol";
import { bisectPhase, bisectRefusal, bisectTags } from "./bisect";

const state = (s: Partial<BisectState>): BisectState => ({ bad: null, good: [], skipped: [], current: null, remaining: null, steps: null, firstBad: null, suspects: [], original: "main", ...s });

describe("bisect", () => {
  it("names the phase", () => {
    expect(bisectPhase(state({ bad: "a" }))).toBe("needGood");
    expect(bisectPhase(state({ good: ["a"] }))).toBe("needBad");
    expect(bisectPhase(state({ bad: "b", good: ["a"] }))).toBe("testing");
    expect(bisectPhase(state({ bad: "b", good: ["a"], suspects: ["b"] }))).toBe("unsure");
    expect(bisectPhase(state({ bad: "b", good: ["a"], firstBad: "b" }))).toBe("found");
  });

  it("tags commits, a verdict over the test mark", () => {
    const tags = bisectTags(state({ bad: "b", good: ["a"], skipped: ["s"], current: "c" }))!;
    expect([...tags.entries()]).toEqual([["c", "test"], ["s", "skip"], ["a", "good"], ["b", "bad"]]);
    expect(bisectTags(state({ bad: "b", good: ["a"], current: "c", firstBad: "b" }))!.get("b")).toBe("first");
    expect(bisectTags(state({ bad: "b", good: ["a"], current: "b" }))!.get("b")).toBe("bad");
    expect(bisectTags(null)).toBeUndefined();
  });

  it("recognizes refusals", () => {
    expect(bisectRefusal("uncommitted changes: commit or stash them before bisecting")).toBe("dirty");
    expect(bisectRefusal("error: Your local changes to the following files would be overwritten by checkout")).toBe("dirty");
    expect(bisectRefusal("the good commit must be older than the bad commit")).toBe("order");
    expect(bisectRefusal("boom")).toBeNull();
  });
});
