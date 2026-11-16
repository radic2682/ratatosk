// localStorage that never throws (private windows, blocked storage).
/** Auto-fetch interval in minutes; 0 = off (default). */
export const AUTO_FETCH_KEY = "ratatosk.autoFetchMin";
/** Minutes between automatic fetches until the user picks another interval (0 = off). */
export const AUTO_FETCH_DEFAULT = 5;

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
/** Pinned repos ({ target, path } pairs): listed first on the home screen and never dropped. */
export const PINNED_KEY = "ratatosk.pinnedRepos";
/** Unpinned entries kept; pinned ones are kept on top of this. */
const RECENT_MAX = 20;
/** The built-in example repo (bridge DEMO_TARGET); it is never recorded. */
const DEMO = "ratatosk:example";

const str = (v: unknown, max = 4096): v is string => typeof v === "string" && v.length > 0 && v.length <= max;
const same = (a: { target: string; path: string }, target: string, path: string) => a.target === target && a.path === path;

/** localStorage is untrusted (hand edits, older versions): keep only well-formed entries, once each. */
function readRecent(): RecentRepo[] {
  const all = readJson<unknown>(RECENT_KEY, []);
  if (!Array.isArray(all)) return [];
  const out: RecentRepo[] = [];
  for (const r of all as Record<string, unknown>[]) {
    if (!r || typeof r !== "object" || !str(r.target, 512) || !str(r.path) || r.target === DEMO) continue;
    if (out.some((x) => same(x, r.target as string, r.path as string))) continue;
    out.push({
      target: r.target,
      path: r.path,
      name: str(r.name, 512) ? r.name : r.path.replace(/\/+$/, "").split("/").pop() || r.path,
      at: typeof r.at === "number" && Number.isFinite(r.at) ? r.at : 0,
      branch: str(r.branch, 512) ? r.branch : null,
    });
  }
  return out;
}

export function pinnedRepos(): { target: string; path: string }[] {
  const all = readJson<unknown>(PINNED_KEY, []);
  if (!Array.isArray(all)) return [];
  const out: { target: string; path: string }[] = [];
  for (const p of all as Record<string, unknown>[]) {
    if (!p || typeof p !== "object" || !str(p.target, 512) || !str(p.path) || p.target === DEMO) continue;
    if (!out.some((x) => same(x, p.target as string, p.path as string))) out.push({ target: p.target, path: p.path });
  }
  return out;
}

export const isPinned = (target: string, path: string) => pinnedRepos().some((p) => same(p, target, path));

export function setPinned(target: string, path: string, pinned: boolean) {
  const rest = pinnedRepos().filter((p) => !same(p, target, path));
  // Newest pin first, the same order the list shows.
  writeJson(PINNED_KEY, pinned && target !== DEMO ? [{ target, path }, ...rest] : rest);
}

export function recentRepos(target?: string): RecentRepo[] {
  return readRecent()
    .filter((r) => !target || r.target === target)
    .sort((a, b) => b.at - a.at);
}

/** Home screen order: pinned repos first (in pin order), then the rest by last opened. */
export function homeRepos(): (RecentRepo & { pinned: boolean })[] {
  const recent = recentRepos();
  const pins = pinnedRepos();
  const pinned = pins.flatMap((p) => recent.filter((r) => same(r, p.target, p.path)).map((r) => ({ ...r, pinned: true })));
  return [...pinned, ...recent.filter((r) => !pins.some((p) => same(p, r.target, r.path))).map((r) => ({ ...r, pinned: false }))];
}

export function rememberRepo(target: string, path: string, name: string, branch: string | null = null) {
  if (target === DEMO) return;
  const pins = pinnedRepos();
  const all = recentRepos().filter((r) => !same(r, target, path));
  all.unshift({ target, path, name, at: Date.now(), branch });
  // Pinned entries never fall off the end.
  let unpinned = 0;
  writeJson(
    RECENT_KEY,
    all.filter((r) => pins.some((p) => same(p, r.target, r.path)) || ++unpinned <= RECENT_MAX),
  );
}

export function forgetRepo(target: string, path: string) {
  writeJson(
    RECENT_KEY,
    recentRepos().filter((r) => !same(r, target, path)),
  );
  setPinned(target, path, false);
}

/** Keeps the recent entry's branch current without reordering the list. */
export function updateRecentBranch(target: string, path: string, branch: string | null) {
  const all = recentRepos();
  const hit = all.find((r) => same(r, target, path));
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
