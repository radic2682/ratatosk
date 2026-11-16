import { describe, expect, it } from "vitest";
import { MockRepo } from "./repo";
import { dateOrder, layoutRows, type MockCommit } from "./lanes";

/** Checks the GraphRow contract: lines between rows connect, nothing dangles. */
function checkContinuity(rows: ReturnType<typeof layoutRows>) {
  const hasChild = new Set(rows.flatMap((r) => r.parents));
  for (let i = 0; i + 1 < rows.length; i++) {
    const tos = new Set(rows[i].down.map((s) => s.to));
    const next = rows[i + 1];
    const starts = new Set([next.lane, ...next.down.map((s) => s.from)]);
    // Every line arriving at row i+1 lands on its dot or continues from it.
    for (const t of tos) expect(starts.has(t), `row ${i} → col ${t} dangles`).toBe(true);
    // A commit with children is reached by a line.
    if (hasChild.has(next.sha)) expect(tos.has(next.lane), `row ${i + 1} not reached`).toBe(true);
    // Pass-through lines in row i+1 came from row i.
    for (const s of next.down) if (s.from !== next.lane) expect(tos.has(s.from), `row ${i + 1} col ${s.from} starts from nothing`).toBe(true);
  }
}

describe("mock lane layout", () => {
  it("handles a fork and a merge", () => {
    const c = (sha: string, parents: string[]): MockCommit => ({ sha, parents, summary: sha, body: "", author: "a", email: "a@example.com", time: 0 });
    const rows = layoutRows([c("m", ["a", "b"]), c("b", ["r"]), c("a", ["r"]), c("r", [])], () => []);
    expect(rows.map((r) => r.lane)).toEqual([0, 1, 0, 0]);
    checkContinuity(rows);
  });

  it("keeps a 5,000-commit history continuous", () => {
    const repo = new MockRepo("/home/dev/projects/ratatosk", "big");
    const { rows, total } = repo.log(0, 10000);
    expect(total).toBe(5000);
    checkContinuity(rows);
    expect(Math.max(...rows.map((r) => r.lane))).toBeLessThan(8);
  });

  it("commit adds a row and moves the branch", () => {
    const repo = new MockRepo("/home/dev/projects/ratatosk", "big");
    const before = repo.log(0, 1).total;
    repo.commit("Test commit", false);
    const after = repo.log(0, 1);
    expect(after.total).toBe(before + 1);
    expect(after.rows[0].summary).toBe("Test commit");
    expect(after.rows[0].refs.some((r) => r.kind === "head")).toBe(true);
    expect(repo.status().staged).toEqual([]);
  });

  it("stage and unstage move files between lists", () => {
    const repo = new MockRepo("/home/dev/projects/ratatosk", "big");
    const path = repo.status().unstaged.find((f) => f.kind === "modified")!.path;
    repo.stage([path]);
    expect(repo.status().unstaged.some((f) => f.path === path)).toBe(false);
    expect(repo.status().staged.some((f) => f.path === path)).toBe(true);
    repo.unstage([path]);
    expect(repo.status().staged.some((f) => f.path === path)).toBe(false);
  });
});

describe("mock date order", () => {
  const c = (sha: string, parents: string[], time: number) => ({ sha, parents, time, summary: sha, body: "", author: "a", email: "a@example.com" });
  it("sorts newest first but never puts a parent above its child", () => {
    // b2 is older than a1 by date but its child b3 is the newest commit.
    const commits = [c("m", ["a1", "b3"], 100), c("a1", ["base"], 50), c("b3", ["b2"], 90), c("b2", ["base"], 10), c("base", [], 5)];
    expect(dateOrder(commits, (x) => x.time).map((x) => x.sha)).toEqual(["m", "b3", "a1", "b2", "base"]);
  });
});

describe("mock graph order", () => {
  it("keeps the line contract in date order", () => {
    const repo = new MockRepo("/home/dev/projects/ratatosk", "big");
    repo.setGraphOrder("commitDate");
    const rows = repo.log(0, 5000).rows;
    checkContinuity(rows);
    expect(repo.info().order).toBe("commitDate");
  });
});
