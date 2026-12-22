import { describe, expect, it } from "vitest";
import { cancelledTab, failedTab, newTab, patchTabs } from "./tabs";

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

describe("a connect that does not finish", () => {
  const restored = { ...newTab(), target: "dev", restorePath: "/r", pendingRepo: "/r", conn: "connecting" as const };
  it("cancelled: a restored tab waits for a click with its repository", () => {
    expect({ ...restored, ...cancelledTab(restored) }).toMatchObject({ conn: "idle", restore: true, restorePath: "/r", target: "dev" });
  });
  it("cancelled: another tab goes back to the connect screen, an open repository stays", () => {
    const t = { ...restored, restorePath: undefined };
    expect(cancelledTab(t)).toMatchObject({ conn: "idle", restore: false, pendingRepo: undefined });
    expect(cancelledTab({ ...t, phase: "repo" })).not.toHaveProperty("restore");
  });
  it("failed: the reason goes to the connect screen, or to the banner of what is open", () => {
    expect(failedTab("why")(restored)).toMatchObject({ conn: "idle", error: "why", pendingRepo: "/r" });
    for (const phase of ["picker", "repo"] as const) expect(failedTab("why")({ ...restored, phase })).toMatchObject({ conn: "closed", connDetail: "why" });
  });
});
