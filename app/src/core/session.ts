// Session restore: which tabs were open (ssh target + repo path) and which one was selected.
// Only what's needed to reconnect is kept: never passwords, keys, prompts or server output.
import { baseName } from "./paths";
import { readJson, writeJson } from "./storage";

export interface SavedTab {
  /** ssh target as the user picked it (alias or user@host:port). */
  target: string;
  /** Repo that was open, or absent when the tab was in the folder browser. */
  path?: string;
}

export interface SavedSession {
  tabs: SavedTab[];
  /** Index into `tabs` of the selected tab. */
  active: number;
}

export const SESSION_KEY = "ratatosk.session";
const MAX_TABS = 12;

/** The part of a tab that session restore looks at. */
export interface TabLike {
  id: string;
  target?: string;
  /** Repo root when a repo is open, or the repo a restore placeholder will open. */
  path?: string;
  /** Example-repo tabs are never saved. */
  demo?: boolean;
}

/** What to save for these tabs; null when there is nothing worth restoring. */
export function sessionOf(tabs: TabLike[], activeId: string): SavedSession | null {
  const keep = tabs.filter((t) => t.target && !t.demo).slice(0, MAX_TABS);
  if (!keep.length) return null;
  const at = keep.findIndex((t) => t.id === activeId);
  return { tabs: keep.map((t) => (t.path ? { target: t.target!, path: t.path } : { target: t.target! })), active: Math.max(0, at) };
}

/** Reads a saved session, dropping anything malformed. */
export function parseSession(raw: unknown): SavedSession | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as { tabs?: unknown; active?: unknown };
  if (!Array.isArray(o.tabs)) return null;
  const tabs: SavedTab[] = [];
  for (const x of o.tabs) {
    if (!x || typeof x !== "object") continue;
    const { target, path } = x as { target?: unknown; path?: unknown };
    if (typeof target !== "string" || !target.trim()) continue;
    tabs.push(typeof path === "string" && path ? { target, path } : { target });
    if (tabs.length === MAX_TABS) break;
  }
  if (!tabs.length) return null;
  const active = typeof o.active === "number" && o.active >= 0 && o.active < tabs.length ? Math.floor(o.active) : 0;
  return { tabs, active };
}

export const loadSession = (): SavedSession | null => parseSession(readJson<unknown>(SESSION_KEY, null));

export function saveSession(s: SavedSession | null) {
  writeJson(SESSION_KEY, s);
}

/** Last path segment, for a restore placeholder's title. */
export function repoName(path: string): string {
  return baseName(path);
}
