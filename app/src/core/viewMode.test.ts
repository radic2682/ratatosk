import { describe, expect, it } from "vitest";
import type { MenuItem } from "../ui/Menu";
import type { ForgeRepo } from "../forge/api";
import { isReadOnlyAction, readOnlyItems, sameView, viewTitle } from "./viewMode";

const item = (label: string, read = false): MenuItem => ({ label, read, onSelect: () => {} });
const sep: MenuItem = { kind: "sep" };
const head = (label: string): MenuItem => ({ kind: "header", label });
const labels = (items: MenuItem[]) => items.map((i) => (i.kind === "sep" ? "-" : i.kind === "header" ? `# ${i.label}` : i.label));

describe("readOnlyItems", () => {
  it("keeps only items marked read", () => {
    expect(labels(readOnlyItems([item("전환"), item("복사", true), item("지우기")]))).toEqual(["복사"]);
  });

  it("drops groups that end up empty and a leading separator", () => {
    const items = [item("전환"), sep, item("태그"), sep, item("복사", true), item("메시지 복사", true), sep, item("Reset")];
    expect(labels(readOnlyItems(items))).toEqual(["복사", "메시지 복사"]);
  });

  it("keeps a separator between two groups that both survive", () => {
    const items = [item("a", true), sep, item("x"), sep, item("b", true)];
    expect(labels(readOnlyItems(items))).toEqual(["a", "-", "b"]);
  });

  it("keeps a header only when something follows it", () => {
    const items = [item("a", true), head("Reset"), item("Soft"), item("Hard"), head("보기"), item("숨기기", true)];
    expect(labels(readOnlyItems(items))).toEqual(["a", "# 보기", "숨기기"]);
  });

  it("returns nothing when nothing is read-only", () => {
    expect(readOnlyItems([item("a"), sep, item("b")])).toEqual([]);
    expect(readOnlyItems([])).toEqual([]);
  });
});

describe("view helpers", () => {
  const repo = (fullName: string): ForgeRepo => ({ fullName, description: null, private: false, fork: false, archived: false, sshUrl: "", httpsUrl: "", updatedAt: "", webUrl: null });

  it("names the tab after the repository", () => {
    expect(viewTitle({ accountId: "a", repo: repo("acme/api-gateway") })).toBe("api-gateway");
    expect(viewTitle({ accountId: "a", repo: repo("group/sub/project") })).toBe("project");
  });

  it("compares account and name", () => {
    const a = { accountId: "a", repo: repo("o/r") };
    expect(sameView(a, { accountId: "a", repo: repo("o/r") })).toBe(true);
    expect(sameView(a, { accountId: "b", repo: repo("o/r") })).toBe(false);
    expect(sameView(a, { accountId: "a", repo: repo("o/x") })).toBe(false);
  });

  it("keeps the reading actions in the palette", () => {
    expect(isReadOnlyAction("fetch")).toBe(true);
    expect(isReadOnlyAction("zoom:1.25")).toBe(true);
    expect(isReadOnlyAction("push")).toBe(false);
    expect(isReadOnlyAction("branch")).toBe(false);
    expect(isReadOnlyAction("stash")).toBe(false);
  });
});
