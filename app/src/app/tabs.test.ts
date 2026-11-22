import { describe, expect, it } from "vitest";
import { newTab, patchTabs } from "./tabs";

describe("patchTabs", () => {
  it("keeps the same array when nothing changes", () => {
    const ts = [newTab(), newTab()];
    expect(patchTabs(ts, ts[0].id, { conn: "idle" })).toBe(ts);
    expect(patchTabs(ts, ts[0].id, () => ({}))).toBe(ts);
    expect(patchTabs(ts, "missing", { conn: "ready" })).toBe(ts);
  });
  it("replaces only the patched tab", () => {
    const ts = [newTab(), newTab()];
    const next = patchTabs(ts, ts[0].id, { conn: "ready" });
    expect(next).not.toBe(ts);
    expect(next[0].conn).toBe("ready");
    expect(next[1]).toBe(ts[1]);
  });
});
