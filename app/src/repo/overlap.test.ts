import { describe, expect, it } from "vitest";
import type { Branch, GraphRow, Refs, Status } from "../protocol";
import { candidates, MAX_BRANCHES, overlaps, ownPaths, tipAuthor, touchLabel } from "./overlap";

const br = (name: string, sha: string): Branch => ({ name, sha, isHead: false, upstream: null, ahead: 0, behind: 0, color: 0 });
const row = (sha: string, author = "x"): GraphRow => ({ sha, short: sha, parents: [], summary: "", author, email: "", time: 0, lane: 0, color: 0, down: [], refs: [] });
const refs = (remote: Branch[]): Refs => ({ head: "main", local: [], remotes: [{ name: "origin", url: null, branches: remote }], tags: [], stashes: [] });

describe("candidates", () => {
  it("leaves out HEAD aliases, the upstream and branches at HEAD; newest first", () => {
    const r = refs([br("origin/HEAD", "m"), br("origin/main", "m"), br("origin/old", "o"), br("origin/new", "n"), br("origin/unseen", "u"), br("origin/same", "h")]);
    const rows = [row("h"), row("n"), row("m"), row("o")];
    expect(candidates(r, "origin/main", "h", rows).map((c) => c.name)).toEqual(["origin/new", "origin/old", "origin/unseen"]);
  });

  it("caps the number of branches", () => {
    const many = Array.from({ length: 80 }, (_, i) => br(`origin/b${i}`, `s${i}`));
    const rows = many.map((b) => row(b.sha)).reverse();
    const c = candidates(refs(many), null, "head", rows);
    expect(c).toHaveLength(MAX_BRANCHES);
    // The most recently updated (earliest in the graph) come first.
    expect(c[0].name).toBe("origin/b79");
  });
});

describe("overlaps", () => {
  const status = (paths: string[]): Status => ({ branch: "f", upstream: null, ahead: 0, behind: 0, staged: [], unstaged: paths.map((p) => ({ path: p, oldPath: p === "new.ts" ? "old.ts" : null, kind: "modified", added: 1, removed: 0 })), operation: null });

  it("intersects own committed and uncommitted changes with each branch", () => {
    const own = ownPaths(status(["src/a.ts", "new.ts"]));
    expect(own).toEqual(["src/a.ts", "new.ts", "old.ts"]);
    const m = overlaps(own, [
      { branch: "origin/x", author: "mina", theirs: ["src/a.ts", "README.md"], mine: ["README.md"] },
      { branch: "origin/y", author: null, theirs: ["src/a.ts", "old.ts"], mine: [] },
      { branch: "origin/merged", author: "jun", theirs: [], mine: ["src/a.ts"] },
    ]);
    expect([...m.keys()]).toEqual(["src/a.ts", "old.ts", "README.md"]);
    expect(m.get("src/a.ts")).toEqual([
      { branch: "origin/x", author: "mina" },
      { branch: "origin/y", author: null },
    ]);
    expect(touchLabel(m.get("src/a.ts")!)).toBe("origin/x (mina), origin/y");
    expect(m.has("unrelated")).toBe(false);
  });

  it("is empty with no changes or no branches", () => {
    expect(overlaps([], [{ branch: "b", author: null, theirs: ["a"], mine: [] }]).size).toBe(0);
    expect(overlaps(["a"], []).size).toBe(0);
    expect(ownPaths(null)).toEqual([]);
  });

  it("finds tip authors among loaded rows", () => {
    expect(tipAuthor([row("a", "mina")], "a")).toBe("mina");
    expect(tipAuthor([], "a")).toBeNull();
  });
});
