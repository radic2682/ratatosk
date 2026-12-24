// The chosen graph theme, remembered per machine and applied as data-graph-theme on <html>
// (the lane colour rules in ui/tokens.css key on it).
import { useSyncExternalStore } from "react";
import { isGraphTheme, type GraphThemeId } from "../core/graphThemes";
import { readJson, writeJson } from "../core/storage";

const KEY = "ratatosk.graphTheme";
const listeners = new Set<() => void>();

const saved = readJson<unknown>(KEY, "default");
let current: GraphThemeId = isGraphTheme(saved) ? saved : "default";

export const getGraphTheme = () => current;

/** Sets the attribute at startup, before the first render. */
export function initGraphTheme() {
  document.documentElement.dataset.graphTheme = current;
}

export function setGraphTheme(id: GraphThemeId) {
  current = id;
  writeJson(KEY, id);
  initGraphTheme();
  for (const fn of listeners) fn();
}

export function useGraphTheme(): GraphThemeId {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    () => current,
  );
}
