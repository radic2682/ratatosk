import { describe, expect, it } from "vitest";
import { setLang } from "../i18n";
import { planIssues, planResultCount, planSteps, type PlanRow } from "./rebase";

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
