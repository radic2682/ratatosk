// Intra-line ("word") diff for a removed line paired with an added line, and
// merging those ranges into syntax-highlight segments.

export interface Range {
  start: number;
  end: number;
}

/** Words, runs of whitespace, and single punctuation characters. */
export function tokenize(s: string): string[] {
  return s.match(/[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu) ?? [];
}

/**
 * Character ranges that differ between `a` and `b`, by LCS over tokens.
 * Returns null when the lines are too different for word marks to help
 * (less than a third in common) or too long to diff cheaply.
 */
export function wordDiff(a: string, b: string): { a: Range[]; b: Range[] } | null {
  if (a === b) return { a: [], b: [] };
  const ta = tokenize(a);
  const tb = tokenize(b);
  if (ta.length * tb.length > 250_000) return null;
  const n = ta.length;
  const m = tb.length;
  // LCS table (lengths), filled from the end.
  const dp: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) dp[i][j] = ta[i] === tb[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const keepA = new Array<boolean>(n).fill(false);
  const keepB = new Array<boolean>(m).fill(false);
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (ta[i] === tb[j]) {
      keepA[i++] = true;
      keepB[j++] = true;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
    else j++;
  }
  // Whitespace alone doesn't make two lines related.
  const solid = (s: string) => s.replace(/\s+/g, "").length;
  const commonChars = ta.reduce((s, t, k) => s + (keepA[k] ? solid(t) : 0), 0);
  if (commonChars < Math.min(solid(a), solid(b)) / 3) return null;
  return { a: ranges(ta, keepA), b: ranges(tb, keepB) };
}

function ranges(tokens: string[], keep: boolean[]): Range[] {
  const out: Range[] = [];
  let pos = 0;
  tokens.forEach((t, k) => {
    if (!keep[k]) {
      const last = out[out.length - 1];
      if (last && last.end === pos) last.end += t.length;
      else out.push({ start: pos, end: pos + t.length });
    }
    pos += t.length;
  });
  return out;
}

export interface Segment {
  text: string;
  /** Syntax class names (e.g. "hljs-keyword"). */
  cls: string;
  /** Inside a changed word range. */
  changed: boolean;
}

/** Splits highlight segments at range boundaries and marks the changed parts. */
export function markRanges(segs: { text: string; cls: string }[], rs: Range[]): Segment[] {
  if (!rs.length) return segs.map((s) => ({ ...s, changed: false }));
  const out: Segment[] = [];
  let pos = 0;
  for (const seg of segs) {
    let i = 0;
    while (i < seg.text.length) {
      const at = pos + i;
      const inside = rs.find((r) => at >= r.start && at < r.end);
      let stop = seg.text.length;
      for (const r of rs) {
        const edge = inside ? (r === inside ? r.end : -1) : r.start > at ? r.start : -1;
        if (edge > at) stop = Math.min(stop, edge - pos);
      }
      out.push({ text: seg.text.slice(i, stop), cls: seg.cls, changed: !!inside });
      i = stop;
    }
    pos += seg.text.length;
  }
  return out;
}
