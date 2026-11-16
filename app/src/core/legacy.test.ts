import { describe, expect, it } from "vitest";
import { renameLegacyKeys } from "./legacy";

class MemoryStorage implements Storage {
  private m = new Map<string, string>();
  get length() {
    return this.m.size;
  }
  clear() {
    this.m.clear();
  }
  getItem(k: string) {
    return this.m.get(k) ?? null;
  }
  key(i: number) {
    return [...this.m.keys()][i] ?? null;
  }
  removeItem(k: string) {
    this.m.delete(k);
  }
  setItem(k: string, v: string) {
    this.m.set(k, v);
  }
}

describe("renameLegacyKeys", () => {
  it("moves strata.* keys to ratatosk.* and keeps newer values", () => {
    const s = new MemoryStorage();
    s.setItem("strata.prefs", '{"a":1}');
    s.setItem("strata.workspaces", "[1]");
    s.setItem("strata.lang", "en");
    s.setItem("ratatosk.lang", "ko");
    s.setItem("other", "x");
    expect(renameLegacyKeys(s)).toBe(2);
    expect(s.getItem("ratatosk.prefs")).toBe('{"a":1}');
    expect(s.getItem("ratatosk.workspaces")).toBe("[1]");
    expect(s.getItem("ratatosk.lang")).toBe("ko");
    expect(s.getItem("strata.prefs")).toBeNull();
    expect(s.getItem("strata.lang")).toBeNull();
    expect(s.getItem("other")).toBe("x");
    // Nothing left to do the second time, and a cleared setting stays cleared.
    s.removeItem("ratatosk.lang");
    expect(renameLegacyKeys(s)).toBe(0);
    expect(s.getItem("ratatosk.lang")).toBeNull();
  });
});
