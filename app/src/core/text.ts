const HANGUL = /[가-힣]/; // i18n-ignore

/** Two letters for an avatar: "Alex Kim" → "AK", "김민준" → "민준". */
export function initials(name: string): string {
  const n = name.trim();
  if (!n) return "?";
  if (HANGUL.test(n)) return n.length >= 3 ? n.slice(-2) : n;
  const parts = n.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return n.slice(0, 2).toUpperCase();
}

export function hashStr(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function splitPath(path: string): { dir: string; name: string } {
  const i = path.lastIndexOf("/");
  return i < 0 ? { dir: "", name: path } : { dir: path.slice(0, i + 1), name: path.slice(i + 1) };
}

export function parentDir(path: string): string {
  const i = path.lastIndexOf("/");
  return i <= 0 ? "/" : path.slice(0, i);
}

/** Backend errors are a headline, a blank line, then details; plain messages have no headline. */
export function splitDetails(message: string): { summary: string | null; detail: string } {
  const i = message.indexOf("\n\n");
  if (i < 0) return { summary: null, detail: message };
  return { summary: message.slice(0, i).trim(), detail: message.slice(i + 2).trim() };
}

/** Accepts `host`, `user@host`, `user@host:port`. */
export function isSshTarget(s: string): boolean {
  const m = /^(?:[\w.-]+@)?([\w.-]+)(?::(\d{1,5}))?$/.exec(s.trim());
  if (!m) return false;
  return !m[2] || (Number(m[2]) > 0 && Number(m[2]) < 65536);
}

/**
 * Commit bodies are usually hard-wrapped at ~72 columns. Joins the lines of
 * each paragraph so they reflow to the panel width, but keeps lists,
 * indented blocks and trailers (`Signed-off-by:`) line by line.
 */
export function reflow(body: string): string {
  const keep = /^(\s|[-*+•]\s|\d+[.)]\s|[A-Z][\w-]+: |>)/;
  return body
    .split(/\n{2,}/)
    .map((para) => {
      const lines = para.split("\n");
      if (lines.some((l) => keep.test(l))) return para;
      return lines.map((l) => l.trim()).join(" ");
    })
    .join("\n\n");
}

/** 1234567 → "1.2 MB" (binary units, one decimal under 10). */
export function fmtBytes(n: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${i === 0 ? v : v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}
