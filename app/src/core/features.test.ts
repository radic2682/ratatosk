import { describe, expect, it } from "vitest";
import type { Hunk } from "../protocol";
import { ignoreOptions, operationName, parseTemplate, recentAuthors, shellQuote, sshCommand, withCoAuthors } from "./commit";
import { flattenHast, imageMime, languageFor } from "./highlight";
import { clickLine, coversHunk } from "./lines";
import { markRanges, tokenize, wordDiff } from "./wordDiff";

describe("wordDiff", () => {
  it("marks only the changed words", () => {
    const d = wordDiff("const color = PALETTE[lane];", "const color = palette.forBranch(lane);")!;
    const pick = (s: string, rs: { start: number; end: number }[]) => rs.map((r) => s.slice(r.start, r.end));
    expect(pick("const color = PALETTE[lane];", d.a)).toEqual(["PALETTE[", "]"]);
    expect(pick("const color = palette.forBranch(lane);", d.b)).toEqual(["palette.forBranch(", ")"]);
  });
  it("gives up on unrelated lines", () => {
    expect(wordDiff("alpha beta gamma", "x = 1;")).toBeNull();
  });
  it("tokenizes Korean as words", () => {
    expect(tokenize("커밋 메시지")).toEqual(["커밋", " ", "메시지"]);
  });
  it("splits highlight segments at changed ranges", () => {
    const segs = markRanges([{ text: "const x", cls: "kw" }, { text: " = 1", cls: "" }], [{ start: 6, end: 9 }]);
    expect(segs.map((s) => [s.text, s.changed])).toEqual([
      ["const ", false],
      ["x", true],
      [" =", true],
      [" 1", false],
    ]);
  });
});

describe("highlight helpers", () => {
  it("flattens a hast tree to class segments", () => {
    const tree = { type: "root", children: [{ type: "element", properties: { className: ["hljs-keyword"] }, children: [{ type: "text", value: "fn" }] }, { type: "text", value: " main" }] };
    expect(flattenHast(tree)).toEqual([
      { text: "fn", cls: "hljs-keyword" },
      { text: " main", cls: "" },
    ]);
  });
  it("maps paths to languages and image types", () => {
    expect(languageFor("src/App.tsx")).toBe("typescript");
    expect(languageFor("Dockerfile")).toBe("dockerfile");
    expect(languageFor("LICENSE")).toBeNull();
    expect(imageMime("a/logo.PNG")).toBe("image/png");
    expect(imageMime("a.txt")).toBeNull();
  });
});

describe("line selection", () => {
  const h: Hunk = {
    id: "x",
    complete: true,
    header: "@@",
    oldStart: 1,
    oldLines: 3,
    newStart: 1,
    newLines: 3,
    lines: [
      { kind: "context", oldNo: 1, newNo: 1, text: "a" },
      { kind: "remove", oldNo: 2, newNo: null, text: "b" },
      { kind: "add", oldNo: null, newNo: 2, text: "B" },
      { kind: "add", oldNo: null, newNo: 3, text: "C" },
    ],
  };
  it("toggles, ignores context, and shift-selects ranges", () => {
    let s = clickLine(null, [h], 0, 0, false, null);
    expect(s).toBeNull();
    s = clickLine(null, [h], 0, 1, false, null);
    expect(s).toEqual({ hunk: 0, lines: [1] });
    s = clickLine(s, [h], 0, 3, true, 1);
    expect(s).toEqual({ hunk: 0, lines: [1, 2, 3] });
    expect(coversHunk(s!, h)).toBe(true);
    s = clickLine(s, [h], 0, 2, false, null);
    expect(s).toEqual({ hunk: 0, lines: [1, 3] });
    expect(coversHunk(s!, h)).toBe(false);
  });
});

describe("commit helpers", () => {
  it("adds co-author trailers once", () => {
    const m = withCoAuthors("Fix it\n\nBody", [{ name: "Sam Lee", email: "sam@example.com" }]);
    expect(m).toBe("Fix it\n\nBody\n\nCo-authored-by: Sam Lee <sam@example.com>");
    expect(withCoAuthors(m, [{ name: "Sam Lee", email: "SAM@example.com" }])).toBe(m);
    const two = withCoAuthors(m, [{ name: "Alex Kim", email: "alex@example.com" }]);
    expect(two.endsWith("Co-authored-by: Sam Lee <sam@example.com>\nCo-authored-by: Alex Kim <alex@example.com>")).toBe(true);
  });
  it("strips comment lines from templates", () => {
    expect(parseTemplate("feat: \n\n# explain why\nDetails")).toEqual({ summary: "feat:", description: "Details" });
  });
  it("ranks recent authors and skips me", () => {
    const rows = [
      { author: "A", email: "a@example.com" },
      { author: "B", email: "b@example.com" },
      { author: "B", email: "b@example.com" },
    ];
    expect(recentAuthors(rows).map((p) => p.name)).toEqual(["B", "A"]);
    expect(recentAuthors(rows, "B@example.com").map((p) => p.name)).toEqual(["A"]);
  });
  it("quotes the ssh command for the remote shell", () => {
    expect(shellQuote("/home/dev/repo")).toBe("/home/dev/repo");
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
    expect(sshCommand("dev@host:2222", "/home/dev/my repo")).toBe(`ssh dev@host:2222 -t 'cd '\\''/home/dev/my repo'\\'' && exec $SHELL -l'`);
  });
  it("offers ignore patterns and names operations", () => {
    expect(ignoreOptions("logs/app.log")).toEqual(["logs/app.log", "*.log", "logs/"]);
    expect(operationName("cherry-pick")).toBe("Cherry-pick");
  });
});
