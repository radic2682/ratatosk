// Pure helpers for the connect screen's ssh host list.
import type { HostEntry } from "../bridge";

/** Hosts shown before 모두 보기 when nothing is typed. */
export const HOSTS_SHOWN = 6;
export const HOSTS_EXPANDED_KEY = "ratatosk.hostsExpanded";

/**
 * Hosts matching every word of `query` (case-insensitive) in the alias, host name or user.
 * An empty query matches all; the config's order is kept.
 */
export function filterHosts(hosts: HostEntry[], query: string): HostEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return hosts;
  return hosts.filter((h) => {
    const hay = `${h.alias} ${h.hostname ?? ""} ${h.user ?? ""} ${h.user ? `${h.user}@${h.hostname ?? h.alias}` : ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}
