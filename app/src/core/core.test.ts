import { describe, expect, it } from "vitest";
import { setLang } from "../i18n";
import { changedCount } from "./changes";
import { chipsOf, columnsFor, graphWidth } from "./graph";
import { initials, isSshTarget, parentDir, splitPath } from "./text";
import { relTime } from "./time";

describe("relTime", () => {
  const now = 1_700_000_000;
  it("speaks Korean by default", () => {
    setLang("ko");
    expect(relTime(now - 10, now)).toBe("방금");
    expect(relTime(now - 5 * 60, now)).toBe("5분 전");
    expect(relTime(now - 3 * 3600, now)).toBe("3시간 전");
    expect(relTime(now - 30 * 3600, now)).toBe("어제");
    expect(relTime(now - 3 * 86400, now)).toBe("3일 전");
    expect(relTime(now - 15 * 86400, now)).toBe("2주 전");
    expect(relTime(now - 400 * 86400, now)).toBe("1년 전");
  });
  it("never goes negative for clock skew", () => {
    expect(relTime(now + 500, now)).toBe("방금");
  });
});

describe("text", () => {
  it("initials", () => {
    expect(initials("Alex Kim")).toBe("AK");
    expect(initials("robin")).toBe("RO");
    expect(initials("김민준")).toBe("민준");
    expect(initials("")).toBe("?");
  });
  it("paths", () => {
    expect(splitPath("src/a/b.ts")).toEqual({ dir: "src/a/", name: "b.ts" });
    expect(splitPath("b.ts")).toEqual({ dir: "", name: "b.ts" });
    expect(parentDir("/home/dev/x")).toBe("/home/dev");
    expect(parentDir("/home")).toBe("/");
  });
  it("ssh targets", () => {
    expect(isSshTarget("dev@host.example.com:2222")).toBe(true);
    expect(isSshTarget("host")).toBe(true);
    expect(isSshTarget("dev@host:70000")).toBe(false);
    expect(isSshTarget("dev host")).toBe(false);
    expect(isSshTarget("")).toBe(false);
  });
});

describe("graph helpers", () => {
  it("folds origin/x into a local x chip", () => {
    const chips = chipsOf([
      { name: "main", kind: "head", color: 0 },
      { name: "origin/main", kind: "remote", color: 0 },
      { name: "origin/other", kind: "remote", color: 0 },
      { name: "v1", kind: "tag", color: 0 },
    ]);
    expect(chips.map((c) => c.name)).toEqual(["main", "origin/other", "v1"]);
    expect(chips[0].synced).toBe(true);
  });
  it("narrow panes drop the sha column and author names", () => {
    expect(columnsFor(560).sha).toBe(0);
    expect(columnsFor(560).authorName).toBe(false);
    expect(columnsFor(1000).sha).toBeGreaterThan(0);
  });
  it("graph column grows with lanes up to a cap", () => {
    expect(graphWidth(1, 200)).toBe(64);
    expect(graphWidth(30, 200)).toBe(200);
  });
  it("counts distinct changed paths", () => {
    const f = (path: string) => ({ path, oldPath: null, kind: "modified" as const, added: 1, removed: 0 });
    expect(changedCount([f("a"), f("b")], [f("a"), f("c")])).toBe(3);
  });
});

describe("errorHint", () => {
  it("spots a rejected push", async () => {
    const { errorHint } = await import("./changes");
    setLang("ko");
    expect(errorHint("gitFailed", " ! [rejected]        main -> main (non-fast-forward)")).toContain("Pull");
    expect(errorHint("conflict")).toContain("충돌");
  });
});

describe("reflow", () => {
  it("joins hard-wrapped paragraphs but keeps lists and trailers", async () => {
    const { reflow } = await import("./text");
    expect(reflow("one two\nthree four\n\n- a\n- b\n\nSigned-off-by: X <x@example.com>")).toBe(
      "one two three four\n\n- a\n- b\n\nSigned-off-by: X <x@example.com>",
    );
  });
});
