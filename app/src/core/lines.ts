// Line selection inside a diff hunk (for staging/discarding chosen lines).
import type { Hunk } from "../protocol";

export interface LineSel {
  hunk: number;
  /** Indexes into Hunk.lines; only add/remove lines are kept. */
  lines: number[];
}

const changeable = (h: Hunk, i: number) => h.lines[i]?.kind === "add" || h.lines[i]?.kind === "remove";

/**
 * Click: toggles one line (a click in another hunk starts over).
 * Shift-click: selects the range from the anchor, within the same hunk.
 */
export function clickLine(sel: LineSel | null, hunks: Hunk[], hunk: number, line: number, shift: boolean, anchor: number | null): LineSel | null {
  const h = hunks[hunk];
  if (!h || !changeable(h, line)) return sel;
  if (shift && sel && sel.hunk === hunk && anchor !== null) {
    const [a, b] = anchor < line ? [anchor, line] : [line, anchor];
    const range: number[] = [];
    for (let i = a; i <= b; i++) if (changeable(h, i)) range.push(i);
    return { hunk, lines: [...new Set([...sel.lines, ...range])].sort((x, y) => x - y) };
  }
  if (!sel || sel.hunk !== hunk) return { hunk, lines: [line] };
  const has = sel.lines.includes(line);
  const lines = has ? sel.lines.filter((x) => x !== line) : [...sel.lines, line].sort((x, y) => x - y);
  return lines.length ? { hunk, lines } : null;
}

/** True when the selection covers every change in the hunk (stage the whole hunk instead). */
export function coversHunk(sel: LineSel, h: Hunk): boolean {
  return h.lines.every((l, i) => !(l.kind === "add" || l.kind === "remove") || sel.lines.includes(i));
}
