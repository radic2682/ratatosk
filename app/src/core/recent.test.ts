import { beforeEach, describe, expect, it } from "vitest";
import { DEMO_TARGET } from "../bridge";
import { paneWidths } from "./layout";
import { forgetRepo, homeRepos, isPinned, PINNED_KEY, pinnedRepos, recentRepos, rememberRepo, setPinned } from "./storage";

beforeEach(() => localStorage.clear());

const seed = (n: number) => {
  for (let i = 0; i < n; i++) rememberRepo("h", `/r/${i}`, `r${i}`);
};

describe("recent repos and pins", () => {
  it("pinned repos come first in pin order, the rest by last opened", () => {
    seed(4);
    setPinned("h", "/r/1", true);
    setPinned("h", "/r/0", true);
    expect(homeRepos().map((r) => [r.path, r.pinned])).toEqual([
      ["/r/0", true],
      ["/r/1", true],
      ["/r/3", false],
      ["/r/2", false],
    ]);
    setPinned("h", "/r/0", false);
    expect(isPinned("h", "/r/0")).toBe(false);
    expect(homeRepos()[0].path).toBe("/r/1");
  });

  it("pinned repos never fall off the end of the list", () => {
    rememberRepo("h", "/keep", "keep");
    setPinned("h", "/keep", true);
    seed(30);
    const all = recentRepos();
    expect(all.some((r) => r.path === "/keep")).toBe(true);
    expect(all.filter((r) => r.path !== "/keep")).toHaveLength(20);
    expect(homeRepos()[0].path).toBe("/keep");
  });

  it("removing from the list also unpins", () => {
    seed(2);
    setPinned("h", "/r/0", true);
    forgetRepo("h", "/r/0");
    expect(pinnedRepos()).toEqual([]);
    expect(recentRepos().map((r) => r.path)).toEqual(["/r/1"]);
  });

  it("the example repo is never recorded or pinned", () => {
    rememberRepo(DEMO_TARGET, "/example", "example");
    setPinned(DEMO_TARGET, "/example", true);
    expect(recentRepos()).toEqual([]);
    expect(pinnedRepos()).toEqual([]);
  });

  it("stored data is untrusted: malformed, duplicate and demo entries are dropped", () => {
    localStorage.setItem(
      "ratatosk.recent",
      JSON.stringify([
        { target: "h", path: "/a", name: "a", at: 5, branch: "main" },
        { target: "h", path: "/a", name: "dup", at: 9 },
        { target: "h", path: "/b", name: 7, at: "x", branch: { evil: 1 } },
        { target: DEMO_TARGET, path: "/example", name: "example", at: 1 },
        { target: "", path: "/c" },
        { path: "/d" },
        null,
        "str",
        42,
      ]),
    );
    localStorage.setItem(PINNED_KEY, JSON.stringify([{ target: "h", path: "/b" }, { target: "h", path: "/b" }, { target: 1, path: "/a" }, null, { target: DEMO_TARGET, path: "/example" }]));
    expect(recentRepos()).toEqual([
      { target: "h", path: "/a", name: "a", at: 5, branch: "main" },
      { target: "h", path: "/b", name: "b", at: 0, branch: null },
    ]);
    expect(pinnedRepos()).toEqual([{ target: "h", path: "/b" }]);
    expect(homeRepos().map((r) => r.path)).toEqual(["/b", "/a"]);
  });

  it("broken JSON or a non-array reads as empty", () => {
    localStorage.setItem("ratatosk.recent", "{broken");
    localStorage.setItem(PINNED_KEY, JSON.stringify({ target: "h", path: "/a" }));
    expect(recentRepos()).toEqual([]);
    expect(pinnedRepos()).toEqual([]);
  });

  it("a pin without a recent entry is not listed", () => {
    setPinned("h", "/gone", true);
    expect(homeRepos()).toEqual([]);
  });
});

describe("pane widths (repo frame while a tab opens)", () => {
  it("defaults by window width", () => {
    expect(paneWidths(1440, null, null)).toMatchObject({ side: 256, panel: 400 });
    expect(paneWidths(1200, null, null)).toMatchObject({ side: 220, panel: 320 });
  });
  it("dragged widths are clamped like RepoView does", () => {
    expect(paneWidths(1440, 1000, 2000)).toMatchObject({ side: 420, panel: 510 });
    expect(paneWidths(1440, 10, 10)).toMatchObject({ side: 200, panel: 320 });
    expect(paneWidths(1440, Number.NaN, null)).toMatchObject({ side: 256, panel: 400 });
  });
});
