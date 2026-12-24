// Pure helpers of the Reflog view (repo/ReflogView.tsx).
import type { ReflogEntry } from "../protocol";

/** Identifies an entry across reloads: new entries shift every `@{n}` selector. */
export const reflogKey = (e: ReflogEntry) => `${e.sha} ${e.date} ${e.action} ${e.message}`;

/** The entry to select after a (re)load: the same one as before, else the newest. */
export function keepSelection(entries: ReflogEntry[], key: string | null): ReflogEntry | null {
  return entries.find((e) => reflogKey(e) === key) ?? entries[0] ?? null;
}

/** The index an arrow, Home or End key moves to; null for other keys. */
export function moveIndex(key: string, index: number, length: number): number | null {
  const to = key === "ArrowDown" ? index + 1 : key === "ArrowUp" ? index - 1 : key === "Home" ? 0 : key === "End" ? length - 1 : null;
  return to === null || length === 0 ? null : Math.max(0, Math.min(length - 1, to));
}
