// Profiling hooks for the graph and live updates. Off by default and free when off (one boolean
// check). Turned on by the browser tests (`window.__RATATOSK_E2E__`), by the real-app runner
// (scripts/e2e) or by hand with `localStorage["ratatosk.perf"] = "1"` and a reload.
//
// Entries go to a ring buffer at `window.__ratatoskPerf` (newest last, at most 500) and to the
// Performance timeline as `ratatosk:<name>` measures, so the DevTools Performance panel shows them.
//   page   a log page: request round trip (ms), decodeMs for the compact expansion, rows
//   draw   one canvas draw of the graph lanes (ms), rows drawn, first row

export interface PerfEntry {
  name: string;
  ms: number;
  at: number;
  [k: string]: unknown;
}

type PerfWindow = { __RATATOSK_E2E__?: boolean; __ratatoskPerfOn?: boolean; __ratatoskPerf?: PerfEntry[] };

const enabled = (() => {
  if (typeof window === "undefined") return false;
  const w = window as unknown as PerfWindow;
  try {
    return !!(w.__RATATOSK_E2E__ || w.__ratatoskPerfOn || localStorage.getItem("ratatosk.perf") === "1");
  } catch {
    return !!(w.__RATATOSK_E2E__ || w.__ratatoskPerfOn);
  }
})();

export const perfOn = () => enabled;

export function perfMark(name: string, ms: number, detail: Record<string, unknown> = {}) {
  if (!enabled) return;
  const w = window as unknown as PerfWindow;
  const buf = (w.__ratatoskPerf ??= []);
  const at = performance.now();
  buf.push({ ...detail, name, ms: Math.round(ms * 100) / 100, at: Math.round(at) });
  if (buf.length > 500) buf.splice(0, buf.length - 500);
  // A measure can't start before time zero, and its detail must survive structured cloning
  // (a draw's detail can hold values that don't); fall back to a bare measure.
  const start = Math.max(0, at - ms);
  for (const opts of [{ start, end: at, detail }, { start, end: at }]) {
    try {
      performance.measure(`ratatosk:${name}`, opts);
      break;
    } catch {
      /* try the next shape; older engines: the buffer is enough */
    }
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
