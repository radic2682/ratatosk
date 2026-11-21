// Pure helpers for the Clone dialog's "내 저장소" list.
import type { ForgeRepo } from "../forge/api";

export type CloneProto = "ssh" | "https";
export const CLONE_PROTO_KEY = "ratatosk.cloneProto";

export const asProto = (v: unknown): CloneProto => (v === "https" ? "https" : "ssh");

/** The address a row fills in. */
export const repoUrl = (r: ForgeRepo, proto: CloneProto) => (proto === "ssh" ? r.sshUrl : r.httpsUrl);

/**
 * Repositories matching every word of `query` (case-insensitive, in the name or the description),
 * in the server's order with archived ones moved to the end.
 */
export function visibleRepos(repos: ForgeRepo[], query: string): ForgeRepo[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = words.length
    ? repos.filter((r) => {
        const hay = `${r.fullName} ${r.description ?? ""}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      })
    : repos;
  return [...hits.filter((r) => !r.archived), ...hits.filter((r) => r.archived)];
}

/** The listed repository a typed or filled address belongs to (either protocol). */
export function repoForUrl(repos: ForgeRepo[], url: string): ForgeRepo | null {
  const u = url.trim();
  return u ? (repos.find((r) => r.sshUrl === u || r.httpsUrl === u) ?? null) : null;
}

/** Next row for an arrow key: stays inside the list, starts at the first/last row. */
export function moveActive(current: number, delta: 1 | -1, count: number): number {
  if (count <= 0) return -1;
  if (current < 0) return delta > 0 ? 0 : count - 1;
  return Math.min(count - 1, Math.max(0, current + delta));
}
