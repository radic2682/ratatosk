import { describe, expect, it } from "vitest";
import { base64ToBytes, bytesToBase64, isMailPatch, patchSummary, textToPatch, utf8Of } from "./patch";

const DIFF = "diff --git a/src/a.c b/src/a.c\n--- a/src/a.c\n+++ b/src/a.c\n@@ -1 +1 @@\n-x\n+y\n";
const MAIL = `From ${"a".repeat(40)} Mon Sep 17 00:00:00 2001\nFrom: Kim <kim@example.invalid>\nSubject: [PATCH] one\n\n---\n${DIFF}`;

describe("patch bytes", () => {
  it("round-trips bytes and refuses to copy non-UTF-8", () => {
    const bytes = Uint8Array.from({ length: 70000 }, (_, i) => i % 256);
    expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
    expect(utf8Of(bytesToBase64(bytes))).toBeNull();
    expect(utf8Of(textToPatch("한글"))).toBe("한글\n");
  });
  it("normalizes pasted text", () => {
    expect(utf8Of(textToPatch("a\r\nb"))).toBe("a\nb\n");
  });
});

describe("patch format", () => {
  it("tells mail patches from bare diffs", () => {
    expect(isMailPatch(MAIL)).toBe(true);
    expect(isMailPatch(DIFF)).toBe(false);
    // a "From:" inside a diff does not make it mail
    expect(isMailPatch(`${DIFF}+From: someone\n`)).toBe(false);
  });
  it("counts commits and files", () => {
    expect(patchSummary(MAIL + MAIL)).toEqual({ commits: 2, files: 1 });
    expect(patchSummary(DIFF)).toEqual({ commits: 0, files: 1 });
  });
});
