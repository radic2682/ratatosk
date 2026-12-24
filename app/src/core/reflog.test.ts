import { describe, expect, it } from "vitest";
import type { ReflogEntry } from "../protocol";
import { keepSelection, moveIndex, reflogKey } from "./reflog";

const entry = (sha: string, n: number, date: number): ReflogEntry => ({ sha, selector: `HEAD@{${n}}`, action: "commit", message: "m", date, reachable: true });

describe("reflog selection", () => {
  it("follows an entry whose selector moved", () => {
    const old = entry("a", 0, 1);
    const now = [entry("b", 0, 2), entry("a", 1, 1)];
    expect(keepSelection(now, reflogKey(old))?.selector).toBe("HEAD@{1}");
  });
  it("tells two visits of one commit apart", () => {
    const now = [entry("a", 0, 5), entry("a", 1, 1)];
    expect(keepSelection(now, reflogKey(now[1]))).toBe(now[1]);
  });
  it("falls back to the newest, or nothing", () => {
    expect(keepSelection([entry("a", 0, 1)], "gone")?.sha).toBe("a");
    expect(keepSelection([], null)).toBeNull();
  });
});

describe("reflog keys", () => {
  it("stays inside the list", () => {
    expect(moveIndex("ArrowDown", 2, 3)).toBe(2);
    expect(moveIndex("ArrowUp", 0, 3)).toBe(0);
    expect(moveIndex("End", 0, 3)).toBe(2);
    expect(moveIndex("Home", 2, 3)).toBe(0);
    expect(moveIndex("Enter", 1, 3)).toBeNull();
    expect(moveIndex("ArrowDown", 0, 0)).toBeNull();
  });
});
