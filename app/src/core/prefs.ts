// App preferences that have no home module of their own (theme, language, zoom, profile photos
// and auto-fetch keep their existing keys). Stored per machine in localStorage, never secrets.
import { useSyncExternalStore } from "react";
import type { ConnectMode } from "../bridge/types";
import type { GraphOrder, PullMode } from "../protocol";
import { readJson, writeJson } from "./storage";

export type DateFormat = "relative" | "absolute";

export interface Prefs {
  /** Offer to reopen last session's tabs on launch. */
  restoreSession: boolean;
  /** Pull mode for repos that have none of their own yet (the toolbar menu sets one per repo). */
  defaultPull: PullMode;
  dateFormat: DateFormat;
  /** Graph row order for repos without one of their own (the graph header menu sets one per repo). */
  graphOrder: GraphOrder;
  /** Graph SHA column (when the pane is wide enough). */
  showSha: boolean;
  /** Commit box starts with Signed-off-by ticked. */
  signOff: boolean;
  /** How to connect to hosts without a mode of their own (connect screen host menu). */
  connectMode: ConnectMode;
  /** Per ssh target: auto (try the agent, fall back), agent, or agentless (never upload). */
  hostModes: Record<string, ConnectMode>;
}

export const PREFS_KEY = "ratatosk.prefs";

export const DEFAULT_PREFS: Prefs = {
  restoreSession: true,
  defaultPull: "default",
  dateFormat: "relative",
  graphOrder: "topo",
  showSha: true,
  signOff: false,
  connectMode: "auto",
  hostModes: {},
};

const MODES: ConnectMode[] = ["auto", "agent", "agentless"];
const PULL_MODES: PullMode[] = ["default", "fastForwardOnly", "merge", "rebase"];
export const GRAPH_ORDERS: GraphOrder[] = ["topo", "commitDate", "authorDate"];

/** Keeps only known keys with valid values, so a hand-edited or old entry can't break the app. */
export function sanitizePrefs(raw: unknown): Prefs {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const bool = (k: keyof Prefs) => (typeof o[k] === "boolean" ? (o[k] as boolean) : (DEFAULT_PREFS[k] as boolean));
  return {
    restoreSession: bool("restoreSession"),
    defaultPull: PULL_MODES.includes(o.defaultPull as PullMode) ? (o.defaultPull as PullMode) : DEFAULT_PREFS.defaultPull,
    dateFormat: o.dateFormat === "absolute" ? "absolute" : "relative",
    graphOrder: GRAPH_ORDERS.includes(o.graphOrder as GraphOrder) ? (o.graphOrder as GraphOrder) : "topo",
    showSha: bool("showSha"),
    signOff: bool("signOff"),
    connectMode: MODES.includes(o.connectMode as ConnectMode) ? (o.connectMode as ConnectMode) : "auto",
    hostModes: Object.fromEntries(
      Object.entries(o.hostModes && typeof o.hostModes === "object" ? (o.hostModes as Record<string, unknown>) : {}).filter(([, v]) => MODES.includes(v as ConnectMode)),
    ) as Record<string, ConnectMode>,
  };
}

let current: Prefs = sanitizePrefs(readJson<unknown>(PREFS_KEY, {}));
const listeners = new Set<() => void>();

export const getPrefs = (): Prefs => current;

export function setPref<K extends keyof Prefs>(key: K, value: Prefs[K]) {
  if (current[key] === value) return;
  current = { ...current, [key]: value };
  writeJson(PREFS_KEY, current);
  for (const fn of listeners) fn();
  // Views that read settings once (auto-fetch, graph) listen for this.
  window.dispatchEvent(new Event("ratatosk-settings"));
}

export function subscribePrefs(fn: () => void) {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

export function usePrefs(): Prefs {
  return useSyncExternalStore(subscribePrefs, getPrefs, getPrefs);
}

/** Connection mode for an ssh target: its own choice, else the default. */
export const modeFor = (target: string): ConnectMode => current.hostModes[target] ?? current.connectMode;

export function setHostMode(target: string, mode: ConnectMode | null) {
  const next = { ...current.hostModes };
  if (mode === null) delete next[target];
  else next[target] = mode;
  setPref("hostModes", next);
}
