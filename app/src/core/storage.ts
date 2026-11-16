// localStorage that never throws (private windows, blocked storage).
/** Auto-fetch interval in minutes; 0 = off (default). */
export const AUTO_FETCH_KEY = "ratatosk.autoFetchMin";

export function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function writeJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage blocked */
  }
}

export interface RecentRepo {
  target: string;
  path: string;
  name: string;
  at: number;
  /** Branch checked out when last seen. */
  branch?: string | null;
}

const RECENT_KEY = "ratatosk.recent";

export function recentRepos(target?: string): RecentRepo[] {
  const all = readJson<RecentRepo[]>(RECENT_KEY, []);
  if (!Array.isArray(all)) return [];
  return all.filter((r) => r && typeof r.path === "string" && (!target || r.target === target)).sort((a, b) => b.at - a.at);
}

export function rememberRepo(target: string, path: string, name: string, branch: string | null = null) {
  const all = recentRepos().filter((r) => !(r.target === target && r.path === path));
  all.unshift({ target, path, name, at: Date.now(), branch });
  writeJson(RECENT_KEY, all.slice(0, 20));
}

export function forgetRepo(target: string, path: string) {
  writeJson(
    RECENT_KEY,
    recentRepos().filter((r) => !(r.target === target && r.path === path)),
  );
}

/** Keeps the recent entry's branch current without reordering the list. */
export function updateRecentBranch(target: string, path: string, branch: string | null) {
  const all = recentRepos();
  const hit = all.find((r) => r.target === target && r.path === path);
  if (!hit || hit.branch === branch) return;
  hit.branch = branch;
  writeJson(RECENT_KEY, all);
}

/** Per-tab drafts (commit message) that survive remounts and reconnects. */
export function readDraft<T>(key: string, fallback: T): T {
  try {
    const raw = sessionStorage.getItem("ratatosk.draft:" + key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export function writeDraft(key: string, value: unknown) {
  try {
    if (value === null) sessionStorage.removeItem("ratatosk.draft:" + key);
    else sessionStorage.setItem("ratatosk.draft:" + key, JSON.stringify(value));
  } catch {
    /* storage blocked */
  }
}
