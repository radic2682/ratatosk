import { describe, expect, it } from "vitest";
import type { ForgeRepo } from "../forge/api";
import { asProto, moveActive, repoForUrl, repoUrl, visibleRepos } from "./cloneRepos";

const repo = (fullName: string, p: Partial<ForgeRepo> = {}): ForgeRepo => ({
  fullName,
  description: null,
  private: false,
  fork: false,
  archived: false,
  sshUrl: `git@example.test:${fullName}.git`,
  httpsUrl: `https://example.test/${fullName}.git`,
  updatedAt: "2026-11-01T00:00:00Z",
  webUrl: null,
  ...p,
});

const list = [repo("dev/notes", { description: "Plain-text Snippets" }), repo("dev/old", { archived: true }), repo("club/scoreboard"), repo("dev/Sandbox")];

describe("clone repo list", () => {
  it("filters by name and description, case-insensitively, all words", () => {
    expect(visibleRepos(list, "").map((r) => r.fullName)).toEqual(["dev/notes", "club/scoreboard", "dev/Sandbox", "dev/old"]);
    expect(visibleRepos(list, "SANDBOX").map((r) => r.fullName)).toEqual(["dev/Sandbox"]);
    expect(visibleRepos(list, "snippets").map((r) => r.fullName)).toEqual(["dev/notes"]);
    expect(visibleRepos(list, "dev text").map((r) => r.fullName)).toEqual(["dev/notes"]);
    expect(visibleRepos(list, "zzz")).toEqual([]);
    expect(visibleRepos(list, "   ")).toHaveLength(4);
  });

  it("keeps the server order and puts archived repositories last", () => {
    expect(visibleRepos([repo("a/x", { archived: true }), repo("b/y"), repo("c/z", { archived: true }), repo("d/w")], "").map((r) => r.fullName)).toEqual(["b/y", "d/w", "a/x", "c/z"]);
  });

  it("picks the address by protocol and finds the repo for either one", () => {
    const r = list[0];
    expect(repoUrl(r, "ssh")).toBe("git@example.test:dev/notes.git");
    expect(repoUrl(r, "https")).toBe("https://example.test/dev/notes.git");
    expect(repoForUrl(list, " https://example.test/dev/notes.git ")).toBe(r);
    expect(repoForUrl(list, r.sshUrl)).toBe(r);
    expect(repoForUrl(list, "git@example.test:other.git")).toBeNull();
    expect(repoForUrl(list, "")).toBeNull();
    expect(asProto("https")).toBe("https");
    expect(asProto("x")).toBe("ssh");
    expect(asProto(null)).toBe("ssh");
  });

  it("moves the active row within bounds", () => {
    expect(moveActive(-1, 1, 3)).toBe(0);
    expect(moveActive(-1, -1, 3)).toBe(2);
    expect(moveActive(0, -1, 3)).toBe(0);
    expect(moveActive(2, 1, 3)).toBe(2);
    expect(moveActive(1, 1, 3)).toBe(2);
    expect(moveActive(0, 1, 0)).toBe(-1);
  });
});
