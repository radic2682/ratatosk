// Profiling hooks for the graph and live updates. Off by default and free when off (one boolean
// check). Turned on by the browser tests (`window.__STRATA_E2E__`), by the real-app runner
// (scripts/e2e) or by hand with `localStorage["strata.perf"] = "1"` and a reload.
//
// Entries go to a ring buffer at `window.__strataPerf` (newest last, at most 500) and to the
// Performance timeline as `strata:<name>` measures, so the DevTools Performance panel shows them.
//   page   a log page: request round trip (ms), decodeMs for the compact expansion, rows
//   draw   one canvas draw of the graph lanes (ms), rows drawn, first row

export interface PerfEntry {
  name: string;
  ms: number;
  at: number;
  [k: string]: unknown;
}

type PerfWindow = { __STRATA_E2E__?: boolean; __strataPerfOn?: boolean; __strataPerf?: PerfEntry[] };

const enabled = (() => {
  if (typeof window === "undefined") return false;
  const w = window as unknown as PerfWindow;
  try {
    return !!(w.__STRATA_E2E__ || w.__strataPerfOn || localStorage.getItem("strata.perf") === "1");
  } catch {
    return !!(w.__STRATA_E2E__ || w.__strataPerfOn);
  }
})();

export const perfOn = () => enabled;

export function perfMark(name: string, ms: number, detail: Record<string, unknown> = {}) {
  if (!enabled) return;
  const w = window as unknown as PerfWindow;
  const buf = (w.__strataPerf ??= []);
  const at = performance.now();
  buf.push({ ...detail, name, ms: Math.round(ms * 100) / 100, at: Math.round(at) });
  if (buf.length > 500) buf.splice(0, buf.length - 500);
  try {
    performance.measure(`strata:${name}`, { start: at - ms, duration: ms, detail });
  } catch {
    /* older engines: the buffer is enough */
  }
}

/** Times `fn` when profiling is on; otherwise just calls it. */
export function perfTime<T>(name: string, fn: () => T, detail?: Record<string, unknown>): T {
  if (!enabled) return fn();
  const t0 = performance.now();
  try {
    return fn();
  } finally {
    perfMark(name, performance.now() - t0, detail);
  }
}
