// UI zoom (화면 크기): 80–150%, remembered per machine, applied through the webview zoom
// so text and canvases stay crisp (the graph redraws when devicePixelRatio changes).
import { useSyncExternalStore } from "react";
import { bridge } from "../bridge";
import { readJson, writeJson } from "../core/storage";

export const ZOOMS = [0.8, 0.9, 1, 1.1, 1.25, 1.5] as const;
const KEY = "ratatosk.zoom";
const listeners = new Set<() => void>();

const nearest = (z: number) => ZOOMS.reduce((a, b) => (Math.abs(b - z) < Math.abs(a - z) ? b : a), 1 as number);
let current = nearest(readJson<number>(KEY, 1));

export const getZoom = () => current;
export const zoomLabel = (z: number) => `${Math.round(z * 100)}%`;

/** Applies a zoom level (snapped to the list) and remembers it. */
export function setZoom(z: number) {
  current = nearest(z);
  writeJson(KEY, current);
  void bridge.setZoom(current).catch((e) => console.warn("zoom failed", e));
  for (const fn of listeners) fn();
}

/** One step up (+1) or down (-1) the list; 0 resets to 100%. */
export function stepZoom(dir: -1 | 0 | 1) {
  if (dir === 0) return setZoom(1);
  const i = ZOOMS.indexOf(current as (typeof ZOOMS)[number]);
  setZoom(ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, i + dir))]);
}

/** Restores the saved zoom at startup. */
export function initZoom() {
  if (current !== 1) void bridge.setZoom(current).catch(() => {});
}

export function useZoom(): number {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    () => current,
  );
}
