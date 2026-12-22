import { parentPath } from "./paths";
const HANGUL = /[가-힣]/; // i18n-ignore

/**
 * Splits a long name so that its end can stay visible while the start is cut: the end is what
 * follows a separator, at most `max` characters ("feature/graph-canvas" → "feature/", "graph-canvas").
 */
export function splitTail(name: string, max = 12): [head: string, tail: string] {
  if (name.length <= max) return ["", name];
  const rest = name.slice(-max);
  const m = /[/._-]/.test(name[name.length - max - 1]) ? rest : (/[/._-](.{5,})$/.exec(rest)?.[1] ?? rest);
  return [name.slice(0, name.length - m.length), m];
}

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
  return parentPath(path);
}

/** Backend errors are a headline, a blank line, then details; plain messages have no headline. */
export function splitDetails(message: string): { summary: string | null; detail: string } {
  const i = message.indexOf("\n\n");
  if (i < 0) return { summary: null, detail: maskUrlsInText(message) };
  return { summary: maskUrlsInText(message.slice(0, i).trim()), detail: maskUrlsInText(message.slice(i + 2).trim()) };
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

/**
 * A URL as it may be shown or copied: credentials in the userinfo are hidden
 * (`https://user:token@host/x` → `https://user:•••@host/x`; a bare token on http(s),
 * `https://token@host`, → `https://•••@host`). ssh-style users (`ssh://git@host`) stay.
 */
export function maskUrl(url: string): string {
  const m = /^([a-z][a-z0-9+.-]*:\/\/)([^@/\s]*)@/i.exec(url);
  if (!m) return url;
  const info = m[2];
  let masked: string;
  if (info.includes(":")) masked = `${info.slice(0, info.indexOf(":"))}:•••`;
  else if (/^https?:\/\/$/i.test(m[1]) && info) masked = "•••";
  else return url;
  return `${m[1]}${masked}@${url.slice(m[0].length)}`;
}

/** True when the URL carries a secret that maskUrl hides. */
export const urlHasSecret = (url: string | null | undefined) => !!url && maskUrl(url) !== url;

/** Every URL inside free text (git output, error details) masked. */
export function maskUrlsInText(text: string): string {
  return text.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"<>`]+/gi, (u) => maskUrl(u));
}
