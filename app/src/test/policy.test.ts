// @vitest-environment node
// Repo-wide rules: i18n coverage, CSP-safe DOM use, colors only in tokens.
import { describe, expect, it } from "vitest";
import { en } from "../i18n/en";
import { read, rel, SRC, T_CALL, uiSources, usedKeys, walk } from "./sources";

describe("i18n", () => {
  it("every t() key has an English entry", () => {
    const missing = [...usedKeys()].filter(([k]) => !(k in en)).map(([k, f]) => `${f}: ${k}`);
    expect(missing).toEqual([]);
  });

  it("the dictionary has no duplicate keys", () => {
    const text = read(`${SRC}/i18n/en.ts`);
    const keys = [...text.matchAll(/^\s*"((?:[^"\\]|\\.)*)":/gm)].map((m) => m[1]);
    const dupes = keys.filter((k, i) => keys.indexOf(k) !== i);
    expect(dupes).toEqual([]);
  });

  it("English entries keep the same placeholders", () => {
    const bad: string[] = [];
    for (const [ko, eng] of Object.entries(en)) {
      const names = (s: string) => [...s.matchAll(/\{(\w+)(?::[^}]*)?\}/g)].map((m) => m[1]).sort().join(",");
      if (names(ko) !== names(eng)) bad.push(ko);
    }
    expect(bad).toEqual([]);
  });

  it("no Korean text outside t()", () => {
    const stray: string[] = [];
    for (const f of uiSources()) {
      if (rel(f) === "i18n/index.ts") continue; // particle tables
      read(f)
        .split("\n")
        .forEach((line, i) => {
          if (/^\s*(\/\/|\*|\/\*)/.test(line) || line.includes("i18n-ignore")) return;
          const rest = line.replace(T_CALL, "").replace(/\/\/.*$/, "");
          if (/[가-힣]/.test(rest)) stray.push(`${rel(f)}:${i + 1}`);
        });
    }
    expect(stray).toEqual([]);
  });
});

describe("CSP and safe rendering", () => {
  const banned: [RegExp, string][] = [
    [/createElement\(\s*["']style["']/, "runtime <style> injection"],
    [/insertAdjacentHTML/, "insertAdjacentHTML"],
    [/dangerouslySetInnerHTML/, "dangerouslySetInnerHTML"],
    [/\.innerHTML\s*=/, "innerHTML assignment"],
    [/setAttribute\(\s*["']style["']/, "style attribute string"],
    [/<select[\s>]/, "native <select>"],
    [/\beval\(|new Function\(/, "eval"],
  ];
  it("sources avoid banned DOM APIs", () => {
    const hits: string[] = [];
    for (const f of walk(SRC, (p) => /\.(ts|tsx)$/.test(p) && !/\.test\.tsx?$/.test(p))) {
      const text = read(f);
      for (const [re, what] of banned) if (re.test(text)) hits.push(`${rel(f)}: ${what}`);
    }
    expect(hits).toEqual([]);
  });
});

describe("design tokens", () => {
  it("color literals live only in tokens.css", () => {
    const hits: string[] = [];
    for (const f of walk(SRC, (p) => p.endsWith(".css"))) {
      if (rel(f) === "ui/tokens.css") continue;
      read(f)
        .split("\n")
        .forEach((line, i) => {
          if (/#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/.test(line)) hits.push(`${rel(f)}:${i + 1}: ${line.trim()}`);
        });
    }
    expect(hits).toEqual([]);
  });

  it("dark theme overrides every light color token", () => {
    const css = read(`${SRC}/ui/tokens.css`);
    const [light, dark] = css.split(':root[data-theme="dark"]');
    const colorVars = (block: string) =>
      [...block.matchAll(/(--[\w-]+):\s*([^;]+);/g)].filter(([, , v]) => /#|rgb/.test(v)).map(([, n]) => n);
    const darkVars = new Set(colorVars(dark));
    // Pure white text on solid fills and the native close-button red stay the same in both themes.
    const same = new Set(["--on-solid", "--wc-close", "--accent-contrast", "--toast-fg", "--badge-m", "--badge-a", "--badge-u", "--badge-d", "--badge-r", "--badge-x", "--toast-live", "--toast-error", "--toast-info", "--toast-dim", "--toast-hover"]);
    const missing = colorVars(light).filter((n) => !darkVars.has(n) && !same.has(n));
    expect(missing).toEqual([]);
  });
});
