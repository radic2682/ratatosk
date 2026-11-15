// Launchpad data shaping (tested in launchpad.test.ts): merge the per-account lists, filter,
// and match items to open repository tabs.
import type { Launchpad, LpItem } from "../forge/api";

export type LpFilter = "all" | "review" | "mine" | "issues";
export type LpGroupId = "review" | "mine" | "issues";

export interface LpEntry extends LpItem {
  accountId: string;
  kind: Launchpad["accounts"][number]["kind"];
}

export interface LpGroup {
  id: LpGroupId;
  items: LpEntry[];
}

const byNewest = (a: LpEntry, b: LpEntry) => b.updatedAt.localeCompare(a.updatedAt);

/** The three groups across accounts, newest first; `filter` keeps one (or all). */
export function lpGroups(data: Launchpad | null, filter: LpFilter): LpGroup[] {
  if (!data) return [];
  const pick = (key: "reviewRequested" | "mine" | "issues") =>
    data.accounts.flatMap((a) => a[key].map((i) => ({ ...i, accountId: a.accountId, kind: a.kind }))).sort(byNewest);
  const all: LpGroup[] = [
    { id: "review", items: pick("reviewRequested") },
    { id: "mine", items: pick("mine") },
    { id: "issues", items: pick("issues") },
  ];
  return filter === "all" ? all : all.filter((g) => g.id === filter);
}

export function lpCounts(data: Launchpad | null): Record<LpGroupId, number> {
  const n = (key: "reviewRequested" | "mine" | "issues") => data?.accounts.reduce((s, a) => s + a[key].length, 0) ?? 0;
  return { review: n("reviewRequested"), mine: n("mine"), issues: n("issues") };
}

/** An open repository tab and what its remotes point at. */
export interface TabRepo {
  tabId: string;
  accountId: string;
  repo: string;
}

/** The open tab holding the item's repository, if any (case-insensitive repo path). */
export function tabFor(item: { accountId: string; repo: string }, tabs: TabRepo[]): string | null {
  const r = item.repo.toLowerCase();
  return tabs.find((t) => t.accountId === item.accountId && t.repo.toLowerCase() === r)?.tabId ?? null;
}

/** "2026-11-15T10:00:00Z" → unix seconds (null when unreadable). */
export function isoToUnix(iso: string): number | null {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms / 1000 : null;
}
