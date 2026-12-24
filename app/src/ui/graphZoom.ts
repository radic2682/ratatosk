// Graph-only zoom (the whole UI has its own in ui/zoom.ts): row height, lanes, nodes and the
// graph's text. Remembered per machine.
import { useSyncExternalStore } from "react";
import { readJson, writeJson } from "../core/storage";

export const GRAPH_ZOOMS = [0.7, 0.8, 0.9, 1, 1.15, 1.3, 1.5] as const;
const KEY = "ratatosk.graphZoom";
const listeners = new Set<() => void>();

const nearest = (z: number) => GRAPH_ZOOMS.reduce((a, b) => (Math.abs(b - z) < Math.abs(a - z) ? b : a), 1 as number);
let current = nearest(readJson<number>(KEY, 1));

export const getGraphZoom = () => current;

/** Applies a level (snapped to the list) and remembers it. */
export function setGraphZoom(z: number) {
  const next = nearest(z);
  if (next === current) return;
  current = next;
  writeJson(KEY, current);
  for (const fn of listeners) fn();
}

/** One step bigger (+1) or smaller (-1); 0 goes back to 100%. */
export function stepGraphZoom(dir: -1 | 0 | 1) {
  if (dir === 0) return setGraphZoom(1);
  const i = GRAPH_ZOOMS.indexOf(current as (typeof GRAPH_ZOOMS)[number]);
  setGraphZoom(GRAPH_ZOOMS[Math.max(0, Math.min(GRAPH_ZOOMS.length - 1, i + dir))]);
}

export function useGraphZoom(): number {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    () => current,
  );
}
