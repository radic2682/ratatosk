import { beforeEach, describe, expect, it } from "vitest";
import { exportWorkspace, importWorkspace, loadWorkspaces, MAX_REPOS, saveWorkspaces, uniqueName, validPath, validTarget, WORKSPACES_KEY } from "./workspaces";
import { lpCounts, lpGroups, tabFor } from "./launchpad";
import type { Launchpad, LpItem } from "../forge/api";

beforeEach(() => localStorage.clear());

describe("workspace files", () => {
  it("round-trips name, targets and paths only", () => {
    const text = exportWorkspace({ id: "x", name: "Payments", repos: [{ target: "dev-server", path: "~/src/pay" }, { target: "dev@build-01:2222", path: "/srv/git/api" }] });
    const v = JSON.parse(text);
    expect(Object.keys(v)).toEqual(["ratatoskWorkspace", "name", "repos"]);
    expect(v.repos[1]).toEqual({ target: "dev@build-01:2222", path: "/srv/git/api" });
    const back = importWorkspace(text);
    expect(back.ok && back.workspace.name).toBe("Payments");
    expect(back.ok && back.workspace.repos).toEqual([
      { target: "dev-server", path: "~/src/pay" },
      { target: "dev@build-01:2222", path: "/srv/git/api" },
    ]);
  });

  it("drops unknown fields and bad repos from untrusted files", () => {
    const r = importWorkspace(
      JSON.stringify({
        ratatoskWorkspace: 1,
        name: "Team",
        token: "secret",
        repos: [
          { target: "ok", path: "~/a", password: "x" },
          { target: "-oProxyCommand=evil", path: "~/b" },
          { target: "host", path: "../etc" },
          { target: "host", path: "relative/path" },
          { target: "host name", path: "~/c" },
          { target: "ok", path: "~/a" },
          { target: 5, path: "~/d" },
        ],
      }),
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.workspace.repos).toEqual([{ target: "ok", path: "~/a" }]);
    expect(r.dropped).toBe(6);
    expect(JSON.stringify(r.workspace)).not.toContain("secret");
  });

  it("says why a file can't be imported", () => {
    expect(importWorkspace("not json")).toEqual({ ok: false, error: "notJson" });
    expect(importWorkspace("{}")).toEqual({ ok: false, error: "notWorkspace" });
    expect(importWorkspace('{"ratatoskWorkspace":"1","repos":[]}')).toEqual({ ok: false, error: "notWorkspace" });
    expect(importWorkspace('{"ratatoskWorkspace":2,"repos":[{"target":"a","path":"~/a"}]}')).toEqual({ ok: false, error: "newer" });
    expect(importWorkspace('{"ratatoskWorkspace":1,"repos":[{"target":"a b","path":"x"}]}')).toEqual({ ok: false, error: "empty" });
  });

  it("reads files saved before the rename from Strata", () => {
    const r = importWorkspace('{"strataWorkspace":1,"name":"team","repos":[{"target":"dev-server","path":"~/a"}]}');
    expect(r.ok && r.workspace.repos).toEqual([{ target: "dev-server", path: "~/a" }]);
    expect(importWorkspace('{"strataWorkspace":2,"repos":[{"target":"a","path":"~/a"}]}')).toEqual({ ok: false, error: "newer" });
  });

  it("caps repos and names", () => {
    const repos = Array.from({ length: 100 }, (_, i) => ({ target: "h", path: `~/r${i}` }));
    const r = importWorkspace(JSON.stringify({ ratatoskWorkspace: 1, name: "x".repeat(200), repos }));
    expect(r.ok && r.workspace.repos.length).toBe(MAX_REPOS);
    expect(r.ok && r.workspace.name).toBe("Workspace");
  });

  it("validates targets and paths", () => {
    expect(validTarget("dev-server")).toBe(true);
    expect(validTarget("me@10.0.0.2:22")).toBe(true);
    expect(validTarget("-p")).toBe(false);
    expect(validTarget("a;b")).toBe(false);
    expect(validPath("~")).toBe(true);
    expect(validPath("/srv/x")).toBe(true);
    expect(validPath("/srv/../etc")).toBe(false);
  });
});

describe("saved workspaces", () => {
  it("survive malformed storage", () => {
    localStorage.setItem(WORKSPACES_KEY, JSON.stringify([{ id: "a", name: "A", repos: [{ target: "h", path: "~/x" }] }, { name: "", repos: [] }, null, 7]));
    expect(loadWorkspaces()).toEqual([{ id: "a", name: "A", repos: [{ target: "h", path: "~/x" }] }]);
    saveWorkspaces([]);
    expect(loadWorkspaces()).toEqual([]);
    localStorage.setItem(WORKSPACES_KEY, "{broken");
    expect(loadWorkspaces()).toEqual([]);
  });
  it("picks free names", () => {
    expect(uniqueName("Team", ["Team", "Team 2"])).toBe("Team 3");
    expect(uniqueName("New", ["Team"])).toBe("New");
  });
});

const item = (repo: string, number: number, updatedAt: string, p: Partial<LpItem> = {}): LpItem => ({ repo, number, title: "", author: "", updatedAt, webUrl: null, draft: false, isPr: true, checks: null, review: null, labels: [], remoteUrl: "", ...p });

describe("launchpad groups", () => {
  const data: Launchpad = {
    accounts: [
      { accountId: "a1", kind: "github", baseUrl: "https://github.com", login: "me", reviewRequested: [item("o/r", 1, "2026-11-01T00:00:00Z")], mine: [item("o/r", 2, "2026-11-03T00:00:00Z")], issues: [], truncated: false, error: null },
      { accountId: "a2", kind: "gitea", baseUrl: "http://localhost:3000", login: "me", reviewRequested: [item("t/s", 5, "2026-11-04T00:00:00Z")], mine: [], issues: [item("t/s", 9, "2026-11-02T00:00:00Z", { isPr: false })], truncated: false, error: null },
    ],
  };
  it("merges accounts newest first and filters", () => {
    const all = lpGroups(data, "all");
    expect(all.map((g) => g.id)).toEqual(["review", "mine", "issues"]);
    expect(all[0].items.map((i) => [i.accountId, i.number])).toEqual([
      ["a2", 5],
      ["a1", 1],
    ]);
    expect(lpGroups(data, "issues").map((g) => g.id)).toEqual(["issues"]);
    expect(lpGroups(null, "all")).toEqual([]);
    expect(lpCounts(data)).toEqual({ review: 2, mine: 1, issues: 1 });
  });
  it("matches items to open tabs by account and repo", () => {
    const tabs = [{ tabId: "t1", accountId: "a2", repo: "T/S" }];
    expect(tabFor({ accountId: "a2", repo: "t/s" }, tabs)).toBe("t1");
    expect(tabFor({ accountId: "a1", repo: "t/s" }, tabs)).toBeNull();
  });
});
