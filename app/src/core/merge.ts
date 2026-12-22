// Three-way merge for the merge editor: base/ours/theirs (index stages 1/2/3) split into chunks
// that are the same everywhere, changed on one side only (taken automatically), or conflicting.

/** Longest common subsequence of two line lists as index pairs (Myers' O((N+M)D) diff). */
export function matchLines(a: readonly string[], b: readonly string[]): [number, number][] {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const off = max;
  const v = new Int32Array(2 * max + 2);
  const trace: Int32Array[] = [];
  outer: for (let d = 0; d <= max; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[off + k] = x;
      if (x >= n && y >= m) {
        trace.push(v.slice());
        break outer;
      }
    }
  }
  // Walk back through the saved frontiers to recover the snake (equal runs).
  const pairs: [number, number][] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 2; d >= 0 && (x > 0 || y > 0); d--) {
    const vd = trace[d];
    const k = x - y;
    const prevK = k === -d || (k !== d && vd[off + k - 1] < vd[off + k + 1]) ? k + 1 : k - 1;
    const prevX = vd[off + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      pairs.push([x, y]);
    }
    if (d > 0) {
      x = prevX;
      y = prevY;
    }
  }
  return pairs.reverse();
}

export type Choice = "ours" | "theirs" | "oursFirst" | "theirsFirst" | "custom";

export type Chunk =
  | { kind: "same"; lines: string[] }
  /** Changed on one side only (or the same way on both): taken without asking. */
  | { kind: "auto"; lines: string[]; side: "ours" | "theirs" | "both" }
  | { kind: "conflict"; base: string[]; ours: string[]; theirs: string[]; choice: Choice | null; custom?: string; /** First line of each side in its file. */ at: { b: number; o: number; t: number } };

const eq = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((l, i) => l === b[i]);

/** Splits into lines, remembering the line ending and whether the text ends with one. */
export function splitText(text: string): { lines: string[]; eol: "\n" | "\r\n"; finalEol: boolean } {
  const eol = /\r\n/.test(text) ? "\r\n" : "\n";
  const finalEol = text.endsWith("\n");
  const body = finalEol ? text.slice(0, text.endsWith("\r\n") ? -2 : -1) : text;
  return { lines: body === "" && !finalEol ? [] : body.split(/\r?\n/), eol, finalEol };
}

/** diff3: chunks of the merge, in file order. */
export function merge3(base: readonly string[], ours: readonly string[], theirs: readonly string[]): Chunk[] {
  const toOurs = new Map(matchLines(base, ours));
  const toTheirs = new Map(matchLines(base, theirs));
  const chunks: Chunk[] = [];
  let b = 0;
  let o = 0;
  let t = 0;
  const push = (c: Chunk) => {
    const last = chunks[chunks.length - 1];
    if (c.kind === "same" && last?.kind === "same") last.lines.push(...c.lines);
    else chunks.push(c);
  };
  const flush = (b2: number, o2: number, t2: number) => {
    const cb = base.slice(b, b2);
    const co = ours.slice(o, o2);
    const ct = theirs.slice(t, t2);
    if (cb.length || co.length || ct.length) {
      const oursChanged = !eq(cb, co);
      const theirsChanged = !eq(cb, ct);
      if (!oursChanged && !theirsChanged) push({ kind: "same", lines: cb });
      else if (!theirsChanged) push({ kind: "auto", lines: co, side: "ours" });
      else if (!oursChanged) push({ kind: "auto", lines: ct, side: "theirs" });
      else if (eq(co, ct)) push({ kind: "auto", lines: co, side: "both" });
      else push({ kind: "conflict", base: cb, ours: co, theirs: ct, choice: null, at: { b, o, t } });
    }
  };
  for (let i = 0; i < base.length; i++) {
    const oi = toOurs.get(i);
    const ti = toTheirs.get(i);
    if (oi === undefined || ti === undefined || oi < o || ti < t) continue;
    flush(i, oi, ti);
    push({ kind: "same", lines: [base[i]] });
    b = i + 1;
    o = oi + 1;
    t = ti + 1;
  }
  flush(base.length, ours.length, theirs.length);
  return chunks;
}

/** Lines a resolved conflict contributes; null while it is unresolved. */
export function resolvedLines(c: Extract<Chunk, { kind: "conflict" }>): string[] | null {
  switch (c.choice) {
    case "ours":
      return c.ours;
    case "theirs":
      return c.theirs;
    case "oursFirst":
      return [...c.ours, ...c.theirs];
    case "theirsFirst":
      return [...c.theirs, ...c.ours];
    case "custom":
      return splitText(c.custom ?? "").lines;
    default:
      return null;
  }
}

/** The merged text, or null while a conflict is unresolved. */
export function mergedText(chunks: readonly Chunk[], eol: "\n" | "\r\n", finalEol: boolean): string | null {
  const out: string[] = [];
  for (const c of chunks) {
    if (c.kind === "conflict") {
      const r = resolvedLines(c);
      if (!r) return null;
      out.push(...r);
    } else out.push(...c.lines);
  }
  return out.join(eol) + (finalEol && out.length ? eol : "");
}

export const conflictCount = (chunks: readonly Chunk[]) => chunks.filter((c) => c.kind === "conflict").length;
export const unresolvedCount = (chunks: readonly Chunk[]) => chunks.filter((c) => c.kind === "conflict" && resolvedLines(c) === null).length;

/** UTF-8 text → base64 (WriteFile's contentBase64). */
export function utf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/**
 * base64 → UTF-8 text (Blob answers), so that utf8Base64 gives the same bytes back: a byte order
 * mark stays in the text, and bytes that are not UTF-8 throw instead of turning into "\uFFFD".
 */
export function base64Utf8(data: string): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(atob(data), (c) => c.charCodeAt(0)));
}
