// localStorage that never throws (private windows, blocked storage).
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
}

const RECENT_KEY = "strata.recent";

export function recentRepos(target?: string): RecentRepo[] {
  const all = readJson<RecentRepo[]>(RECENT_KEY, []);
  if (!Array.isArray(all)) return [];
  return all.filter((r) => r && typeof r.path === "string" && (!target || r.target === target)).sort((a, b) => b.at - a.at);
}

export function rememberRepo(target: string, path: string, name: string) {
  const all = recentRepos().filter((r) => !(r.target === target && r.path === path));
  all.unshift({ target, path, name, at: Date.now() });
  writeJson(RECENT_KEY, all.slice(0, 20));
}

export function forgetRepo(target: string, path: string) {
  writeJson(
    RECENT_KEY,
    recentRepos().filter((r) => !(r.target === target && r.path === path)),
  );
}
