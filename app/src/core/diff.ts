// Pure helpers for showing diffs.
import type { DiffLine, Hunk } from "../protocol";

export interface SplitRow {
  left: DiffLine | null;
  right: DiffLine | null;
}

/**
 * Pairs a hunk's lines for side-by-side view: context lines sit on both
 * sides; a run of removals is matched line by line with the additions that
 * follow it, the longer side leaving blanks on the other.
 */
export function splitRows(h: Hunk): SplitRow[] {
  const out: SplitRow[] = [];
  const lines = h.lines;
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (l.kind === "context" || l.kind === "noNewline") {
      out.push({ left: l, right: l });
      i++;
      continue;
    }
    const removed: DiffLine[] = [];
    const added: DiffLine[] = [];
    while (i < lines.length && lines[i].kind === "remove") removed.push(lines[i++]);
    while (i < lines.length && lines[i].kind === "add") added.push(lines[i++]);
    const n = Math.max(removed.length, added.length);
    for (let k = 0; k < n; k++) out.push({ left: removed[k] ?? null, right: added[k] ?? null });
  }
  return out;
}

/** Widest line number in a diff, for sizing the gutter. */
export function maxLineNo(hunks: Hunk[]): number {
  let m = 0;
  for (const h of hunks) m = Math.max(m, h.oldStart + h.oldLines, h.newStart + h.newLines);
  return m;
}
