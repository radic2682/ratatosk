// Reads app sources for the policy tests (node only).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

export const SRC = join(__dirname, "..");

export function walk(dir: string, filter: (p: string) => boolean): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p, filter));
    else if (filter(p)) out.push(p);
  }
  return out;
}

export const rel = (p: string) => relative(SRC, p).split(sep).join("/");
export const read = (p: string) => readFileSync(p, "utf8");

/** UI code: .ts/.tsx under src, without tests, the mock server and the dictionary. */
export function uiSources(): string[] {
  return walk(SRC, (p) => /\.(ts|tsx)$/.test(p) && !/\.test\.tsx?$/.test(p)).filter((p) => {
    const r = rel(p);
    return !r.startsWith("bridge/mock/") && !r.startsWith("test/") && r !== "i18n/en.ts";
  });
}

export const T_CALL = /\bt\(\s*"((?:[^"\\]|\\.)*)"/g;

export function usedKeys(): Map<string, string> {
  const keys = new Map<string, string>();
  for (const f of uiSources()) for (const m of read(f).matchAll(T_CALL)) keys.set(m[1], rel(f));
  return keys;
}
