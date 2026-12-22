import { describe, expect, it } from "vitest";
import { base64Utf8, conflictCount, matchLines, merge3, mergedText, splitText, unresolvedCount, utf8Base64, type Chunk } from "./merge";

const L = (s: string) => (s ? s.split(" ") : []);

describe("matchLines", () => {
  it("finds a longest common subsequence", () => {
    const a = L("a b c d e");
    const b = L("a x c d y e");
    const pairs = matchLines(a, b);
    expect(pairs).toEqual([
      [0, 0],
      [2, 2],
      [3, 3],
      [4, 5],
    ]);
  });
  it("handles empty sides", () => {
    expect(matchLines([], L("a b"))).toEqual([]);
    expect(matchLines(L("a b"), [])).toEqual([]);
  });
  it("matches against a brute-force LCS length on random inputs", () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) % 4).toString();
    const lcs = (a: string[], b: string[]) => {
      const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
      for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
      return dp[a.length][b.length];
    };
    for (let n = 0; n < 200; n++) {
      const a = Array.from({ length: n % 13 }, rnd);
      const b = Array.from({ length: (n * 7) % 11 }, rnd);
      const p = matchLines(a, b);
      expect(p.length).toBe(lcs(a, b));
      for (const [i, j] of p) expect(a[i]).toBe(b[j]);
      for (let k = 1; k < p.length; k++) expect(p[k][0] > p[k - 1][0] && p[k][1] > p[k - 1][1]).toBe(true);
    }
  });
});

describe("merge3", () => {
  it("takes one-sided changes and reports real conflicts", () => {
    const base = L("a b c d e");
    const ours = L("a B c d e");
    const theirs = L("a b c D e");
    const chunks = merge3(base, ours, theirs);
    expect(conflictCount(chunks)).toBe(0);
    expect(mergedText(chunks, "\n", false)).toBe("a\nB\nc\nD\ne");
  });

  it("marks overlapping edits as a conflict and resolves by choice", () => {
    const chunks = merge3(L("a b c"), L("a X c"), L("a Y c"));
    expect(chunks.map((c) => c.kind)).toEqual(["same", "conflict", "same"]);
    const c = chunks[1] as Extract<Chunk, { kind: "conflict" }>;
    expect([c.base, c.ours, c.theirs]).toEqual([["b"], ["X"], ["Y"]]);
    expect(unresolvedCount(chunks)).toBe(1);
    expect(mergedText(chunks, "\n", true)).toBeNull();
    c.choice = "theirsFirst";
    expect(mergedText(chunks, "\n", true)).toBe("a\nY\nX\nc\n");
    c.choice = "custom";
    c.custom = "Z1\nZ2";
    expect(mergedText(chunks, "\r\n", false)).toBe("a\r\nZ1\r\nZ2\r\nc");
    expect(unresolvedCount(chunks)).toBe(0);
  });

  it("treats identical changes on both sides as clean", () => {
    const chunks = merge3(L("a b"), L("a c"), L("a c"));
    expect(chunks.find((c) => c.kind === "auto")).toMatchObject({ side: "both", lines: ["c"] });
  });

  it("merges against an empty base (add/add)", () => {
    const chunks = merge3([], L("x y"), L("x z"));
    expect(conflictCount(chunks)).toBe(1);
  });
});

describe("text helpers", () => {
  it("keeps line endings", () => {
    expect(splitText("a\r\nb\r\n")).toEqual({ lines: ["a", "b"], eol: "\r\n", finalEol: true });
    expect(splitText("a\nb")).toEqual({ lines: ["a", "b"], eol: "\n", finalEol: false });
    expect(splitText("")).toEqual({ lines: [], eol: "\n", finalEol: false });
  });
  it("round-trips UTF-8 through base64", () => {
    const s = "한글 줄\nemoji ✓\n";
    expect(base64Utf8(utf8Base64(s))).toBe(s);
  });
  it("keeps a byte order mark through a merge, byte for byte", () => {
    const b64 = (bytes: number[]) => btoa(String.fromCharCode(...bytes));
    const file = [0xef, 0xbb, 0xbf, 0x61, 0x0d, 0x0a, 0x62, 0x0d, 0x0a];
    const s = splitText(base64Utf8(b64(file)));
    expect(utf8Base64(mergedText(merge3(s.lines, s.lines, s.lines), s.eol, s.finalEol)!)).toBe(b64(file));
  });
  it("refuses text that is not UTF-8 (EUC-KR here) instead of replacing it", () => {
    expect(() => base64Utf8(btoa(String.fromCharCode(0xc7, 0xd1, 0xb1, 0xdb, 0x0a)))).toThrow();
  });
});
