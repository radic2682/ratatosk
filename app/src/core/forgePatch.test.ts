import { describe, expect, test } from "vitest";
import { parsePatch } from "./forgePatch";

describe("parsePatch", () => {
  test("numbers the lines of each side", () => {
    const [a, b] = parsePatch("@@ -1,3 +1,3 @@ fn x\n one\n-two\n+2\n three\n@@ -10 +10,2 @@\n+new\n ten\n\\ No newline at end of file\n");
    expect(a.lines.map((l) => [l.kind, l.oldNo, l.newNo, l.text])).toEqual([
      ["context", 1, 1, "one"],
      ["remove", 2, null, "two"],
      ["add", null, 2, "2"],
      ["context", 3, 3, "three"],
    ]);
    expect(b.lines.map((l) => [l.kind, l.newNo])).toEqual([
      ["add", 10],
      ["context", 11],
      ["noNewline", null],
    ]);
  });

  test("new file and empty patch", () => {
    expect(parsePatch("@@ -0,0 +1,2 @@\n+a\n+b")[0].lines.map((l) => l.newNo)).toEqual([1, 2]);
    expect(parsePatch("")).toEqual([]);
  });
});
