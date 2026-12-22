import { describe, expect, it } from "vitest";
import { hasConflictMarkers, sideNames, type OpHead } from "./conflict";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const head = (operation: string | null, branch: string | null = "main"): OpHead => ({
  operation,
  branch,
  headSha: A,
  branches: [
    { name: "main", sha: A },
    { name: "feature/x", sha: B },
    { name: "origin/feature/x", sha: B },
  ],
});

describe("hasConflictMarkers", () => {
  it("finds the markers git leaves, with either line ending", () => {
    expect(hasConflictMarkers("a\n<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> feature/x\nb\n")).toBe(true);
    expect(hasConflictMarkers("a\r\n<<<<<<< HEAD\r\nx\r\n=======\r\ny\r\n>>>>>>> feature/x\r\n")).toBe(true);
  });
  it("is quiet on headings, shifts and text about markers", () => {
    expect(hasConflictMarkers("Title\n=======\n")).toBe(false);
    expect(hasConflictMarkers("  <<<<<<< HEAD\n  >>>>>>> x\n")).toBe(false);
    expect(hasConflictMarkers("<<<<<<<<<<\n>>>>>>>>>>\n")).toBe(false);
  });
});

describe("sideNames", () => {
  it("merge: the checked-out branch and the merged one", () => {
    expect(sideNames(head("merge"), { head: B + "\n", message: "Merge branch 'topic' into main\n" })).toEqual({ base: null, ours: "main", theirs: "topic" });
    // An edited or missing message: the branch at MERGE_HEAD, else the commit.
    expect(sideNames(head("merge"), { head: B, message: null }).theirs).toBe("feature/x");
    expect(sideNames(head("merge"), { head: C, message: "Merge commit 'cccc'" }).theirs).toBe("ccccccc");
    // 'x' of a URL is that remote's branch, not ours of the same name.
    expect(sideNames(head("merge"), { head: C, message: "Merge branch 'main' of git.example.com:team/repo" }).theirs).toBe("ccccccc");
  });
  it("rebase: ours is what we rebase onto, theirs our own commit", () => {
    expect(sideNames(head("rebase", null), { head: C, onto: A, headName: "refs/heads/feature/x\n" })).toEqual({ base: "ccccccc^", ours: "main", theirs: "feature/x · ccccccc" });
    expect(sideNames(head("rebase", null), { head: null, onto: null, headName: null })).toEqual({ base: null, ours: null, theirs: null });
  });
  it("cherry-pick and revert name the commit", () => {
    expect(sideNames(head("cherry-pick"), { head: C })).toEqual({ base: "ccccccc^", ours: "main", theirs: "ccccccc" });
    expect(sideNames(head("revert", null), { head: C })).toEqual({ base: "ccccccc", ours: "aaaaaaa", theirs: "ccccccc^" });
  });
  it("says nothing it doesn't know", () => {
    expect(sideNames(head("merge"), { head: null })).toEqual({ base: null, ours: "main", theirs: null });
    expect(sideNames(head(null), { head: null })).toEqual({ base: null, ours: "main", theirs: null });
  });
});
