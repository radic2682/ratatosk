import { describe, expect, it } from "vitest";
import { setLang } from "../i18n";
import { canMove, planIssues, planResultCount, planRows, planSteps, type PlanRow } from "./rebase";

const row = (sha: string, action: PlanRow["action"], message = ""): PlanRow => ({ sha, short: sha, summary: `s ${sha}`, author: "A", time: 0, action, message });

describe("interactive rebase plan", () => {
  setLang("en");
  it("counts the commits left after squash, fixup and drop", () => {
    expect(planResultCount([row("a", "pick"), row("b", "squash"), row("c", "fixup"), row("d", "drop"), row("e", "reword", "x")])).toBe(2);
  });
  it("rejects a leading squash/fixup, empty rewords and dropping everything", () => {
    expect(planIssues([row("a", "drop"), row("b", "fixup")])).toHaveLength(1);
    expect(planIssues([row("a", "reword", "  ")])).toHaveLength(1);
    expect(planIssues([row("a", "drop"), row("b", "drop")])).toHaveLength(1);
    expect(planIssues([row("a", "pick"), row("b", "squash")])).toEqual([]);
  });
  it("sends messages only where the protocol allows them", () => {
    expect(planSteps([row("a", "reword", " new\n"), row("b", "squash", ""), row("c", "squash", "both"), row("d", "pick", "ignored")])).toEqual([
      { sha: "a", action: "reword", message: "new" },
      { sha: "b", action: "squash", message: null },
      { sha: "c", action: "squash", message: "both" },
      { sha: "d", action: "pick", message: null },
    ]);
  });
});

describe("keeping merges", () => {
  const c = (sha: string, merge = false) => ({ sha, short: sha, summary: sha, author: "A", time: 0, ...(merge ? { merge: true } : {}) });
  const commits = [c("a"), c("b"), c("m", true), c("d"), c("e")];
  const lines = [
    { kind: "label" as const, line: "label onto", segment: 0 },
    { kind: "pick" as const, line: "pick a", sha: "a", segment: 1 },
    { kind: "pick" as const, line: "pick b", sha: "b", segment: 1 },
    { kind: "label" as const, line: "label side", segment: 2 },
    { kind: "reset" as const, line: "reset onto", segment: 3 },
    { kind: "merge" as const, line: "merge -C m side", sha: "m", segment: 4 },
    { kind: "pick" as const, line: "pick d", sha: "d", segment: 5 },
    { kind: "pick" as const, line: "pick e", sha: "e", segment: 5 },
  ];
  const rows = planRows(commits, lines);
  it("orders rows by the todo and keeps segments", () => {
    expect(rows.map((r) => `${r.sha}:${r.segment}${r.merge ? "M" : ""}`)).toEqual(["a:1", "b:1", "m:4M", "d:5", "e:5"]);
  });
  it("moves only within a segment, never a merge", () => {
    expect(canMove(rows, 0, 1)).toBe(true);
    expect(canMove(rows, 1, 3)).toBe(false);
    expect(canMove(rows, 2, 3)).toBe(false);
    expect(canMove(rows, 4, 3)).toBe(true);
  });
  it("checks the first commit of every segment and leaves merges out of the steps", () => {
    const r = rows.map((x) => (x.sha === "d" ? { ...x, action: "fixup" as const } : x));
    expect(planIssues(r)).toHaveLength(1);
    expect(planSteps(rows).map((s) => s.sha)).toEqual(["a", "b", "d", "e"]);
    expect(planResultCount(rows)).toBe(5);
  });
});
