// UI text is Korean first: t('한국어 문장') looks the sentence up in the English
// dictionary when the UI runs in English and falls back to Korean.
//
// Placeholders: `{name}`. Korean particles after a placeholder are picked from
// the value: `{name:으로}` gives "main으로" / "dev로", and works for
// 은/는 이/가 을/를 과/와 으로/로 이에요/예요. English strings just use `{name}`.
import { en } from "./en";

export type Lang = "ko" | "en";
export type LangPref = Lang | "system";
const KEY = "ratatosk.lang";

/** No saved choice: the language picked in the setup window (set before the page runs by
 * app/src-tauri/src/locale.rs), then the OS language. */
function systemLang(): Lang {
  const installed = (globalThis as { __RATATOSK_INSTALLER_LANG__?: unknown }).__RATATOSK_INSTALLER_LANG__;
  if (installed === "ko" || installed === "en") return installed;
  const nav = typeof navigator !== "undefined" ? navigator.language : "ko";
  return nav.toLowerCase().startsWith("ko") ? "ko" : "en";
}

function savedPref(): LangPref {
  try {
    const saved = localStorage.getItem(KEY);
    if (saved === "ko" || saved === "en") return saved;
  } catch {
    /* storage blocked */
  }
  return "system";
}

let pref: LangPref = savedPref();
let lang: Lang = pref === "system" ? systemLang() : pref;
const listeners = new Set<() => void>();

export const getLang = () => lang;
export const getLangPref = () => pref;

/** Saved choice wins; "system" follows the OS language. */
export function setLangPref(p: LangPref) {
  pref = p;
  lang = p === "system" ? systemLang() : p;
  try {
    if (p === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, p);
  } catch {
    /* storage blocked */
  }
  if (typeof document !== "undefined") document.documentElement.lang = lang;
  listeners.forEach((f) => f());
}

export const setLang = (l: Lang) => setLangPref(l);
export function onLangChange(f: () => void) {
  listeners.add(f);
  return () => listeners.delete(f);
}

type Params = Record<string, string | number>;

// ───────────── Korean particles ─────────────

const PAIRS: Record<string, [string, string]> = {
  // [after a final consonant, after a vowel]
  은: ["은", "는"],
  는: ["은", "는"],
  이: ["이", "가"],
  가: ["이", "가"],
  을: ["을", "를"],
  를: ["을", "를"],
  과: ["과", "와"],
  와: ["과", "와"],
  으로: ["으로", "로"],
  로: ["으로", "로"],
  이에요: ["이에요", "예요"],
  예요: ["이에요", "예요"],
};

/**
 * Final sound of each Latin letter read as a letter name (PR = 피알, API = 에이피아이, MR = 엠알):
 * ㄹ for L (엘) and R (알), another consonant for M (엠) and N (엔), a vowel for the rest
 * (에이 비 씨 디 이 에프 지 에이치 아이 제이 케이 오 피 큐 에스 티 유 브이 더블유 엑스 와이 제트).
 */
export const LETTER_FINAL: Record<string, "none" | "rieul" | "other"> = Object.fromEntries(
  "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").map((c) => [c, c === "L" || c === "R" ? "rieul" : c === "M" || c === "N" ? "other" : "none"]),
) as Record<string, "none" | "rieul" | "other">;

/**
 * How Korean speakers end common English words in git names (테스트를, 셋을, 깃을, 메인을, 데브를,
 * 피처를, 릴리스를, 핫픽스를, 픽스를, 독스를 …). Checked before the spelling rules below.
 */
export const EN_FINAL: Record<string, "none" | "rieul" | "other"> = {
  test: "none",
  set: "other",
  git: "other",
  main: "other",
  master: "none",
  dev: "none",
  develop: "other",
  feature: "none",
  release: "none",
  hotfix: "none",
  bugfix: "none",
  fix: "none",
  docs: "none",
  doc: "none",
  check: "none",
  theme: "none",
  readme: "none",
  config: "none",
  debug: "none",
  build: "none",
  src: "none",
  lib: "other",
  origin: "other",
  upstream: "other",
  stash: "none",
  patch: "none",
  push: "none",
  pull: "rieul",
  merge: "none",
  rebase: "none",
  commit: "other",
  topic: "other",
  logic: "other",
  web: "other",
  app: "other",
};

/**
 * Final sound of an English word as read in Korean, from its spelling: the exceptions above, then
 * silent e (code 코드, page 페이지; but -le 엘 → ㄹ and -me/-ne 임/인 → consonant), clusters that end
 * in a vowel sound (st 스트, sk 스크, ld 드, nd 드, lt 트, s/x 스, sh/ch 시/치), then single letters.
 */
export function englishFinal(word: string): "none" | "rieul" | "other" {
  const w = word.toLowerCase();
  if (EN_FINAL[w]) return EN_FINAL[w];
  if (/le$/.test(w) || /l$/.test(w)) return "rieul";
  if (/[mn]e$/.test(w)) return "other";
  if (/[b-df-hj-np-tv-z]e$/.test(w)) return "none";
  if (/ng$/.test(w)) return "other";
  if (/(st|sk|sp|ft|xt|nd|ld|lt|lp|nk|nt|pt|ct|rd|rt|rk|rn|rm)$/.test(w)) return /r[nm]$/.test(w) ? "other" : "none";
  if (/(s|x|z|sh|ch|ge|ce)$/.test(w)) return "none";
  if (/(m|n|ic|ck|[aeiou][bptk])$/.test(w)) return "other";
  return "none";
}

/** Final consonant of the last spoken syllable: "none", "rieul" (ㄹ) or "other". */
export function finalSound(word: string): "none" | "rieul" | "other" {
  const w = word.trim();
  for (let i = w.length - 1; i >= 0; i--) {
    const c = w[i];
    const code = c.charCodeAt(0);
    if (code >= 0xac00 && code <= 0xd7a3) {
      const jong = (code - 0xac00) % 28;
      return jong === 0 ? "none" : jong === 8 ? "rieul" : "other";
    }
    if (/[0-9]/.test(c)) {
      // 영 일 이 삼 사 오 육 칠 팔 구
      return ["other", "rieul", "none", "other", "none", "none", "other", "rieul", "rieul", "none"][Number(c)] as "none" | "rieul" | "other";
    }
    if (/[a-z]/i.test(c)) {
      // An acronym (PR, API, CI, URL) is read letter by letter: its last letter's name decides.
      const word = /[A-Za-z]+$/.exec(w.slice(0, i + 1))![0];
      if (/^[A-Z]+$/.test(word)) return LETTER_FINAL[c.toUpperCase()];
      return englishFinal(word.toLowerCase());
    }
    // punctuation, slashes, brackets: look further left
  }
  return "none";
}

export function josa(word: string, particle: string): string {
  const pair = PAIRS[particle];
  if (!pair) return word + particle;
  const f = finalSound(word);
  if (pair[0] === "으로") return word + (f === "other" ? "으로" : "로");
  return word + (f === "none" ? pair[1] : pair[0]);
}

export function format(template: string, params?: Params, korean = true): string {
  if (!params) return template;
  return template.replace(/\{(\w+)(?::([가-힣]+))?\}/g, (m, key: string, particle?: string) => {
    if (!(key in params)) return m;
    const v = String(params[key]);
    return particle && korean ? josa(v, particle) : v;
  });
}

export function t(ko: string, params?: Params): string {
  if (lang === "en") {
    const e = en[ko];
    if (e !== undefined) return format(e, params, false);
  }
  return format(ko, params, true);
}
