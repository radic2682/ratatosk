import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { coalesce } from "./coalesce";

describe("coalesce", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** A refresh that takes `ms` and counts its runs. */
  const slow = (ms: number) => {
    const s = { runs: 0, active: 0, maxActive: 0 };
    const fn = async () => {
      s.runs++;
      s.active++;
      s.maxActive = Math.max(s.maxActive, s.active);
      await new Promise((r) => setTimeout(r, ms));
      s.active--;
    };
    return { s, fn };
  };

  it("a burst inside the window costs one run", async () => {
    const { s, fn } = slow(10);
    const c = coalesce(fn, 40);
    const all = Promise.all([c(), c(), c(), c()]);
    await vi.advanceTimersByTimeAsync(39);
    expect(s.runs).toBe(0);
    await vi.advanceTimersByTimeAsync(20);
    await all;
    expect(s.runs).toBe(1);
  });

  it("calls during a run share one trailing run, never two at once", async () => {
    const { s, fn } = slow(100);
    const c = coalesce(fn, 20);
    void c();
    await vi.advanceTimersByTimeAsync(30); // run 1 started
    const late = [c(), c(), c()];
    await vi.advanceTimersByTimeAsync(500);
    await Promise.all(late);
    expect(s.runs).toBe(2);
    expect(s.maxActive).toBe(1);
  });

  it("without a delay it starts at once", async () => {
    const { s, fn } = slow(5);
    const c = coalesce(fn);
    const p = c();
    expect(s.runs).toBe(1);
    await vi.advanceTimersByTimeAsync(10);
    await p;
  });

  it("a failing refresh still resolves its callers and allows later runs", async () => {
    let n = 0;
    const c = coalesce(async () => {
      n++;
      throw new Error("boom");
    }, 10);
    const p = c();
    await vi.advanceTimersByTimeAsync(20);
    await p;
    const q = c();
    await vi.advanceTimersByTimeAsync(20);
    await q;
    expect(n).toBe(2);
  });

  it("cancel drops a pending run and resolves its callers", async () => {
    const { s, fn } = slow(5);
    const c = coalesce(fn, 50);
    const p = c();
    c.cancel();
    await p;
    await vi.advanceTimersByTimeAsync(100);
    expect(s.runs).toBe(0);
  });
});
