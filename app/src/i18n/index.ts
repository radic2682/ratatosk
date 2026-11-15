// UI text is Korean first: t('한국어 문장') looks the sentence up in the English
// dictionary when the UI runs in English and falls back to Korean.
//
// Placeholders: `{name}`. Korean particles after a placeholder are picked from
// the value: `{name:으로}` gives "main으로" / "dev로", and works for
// 은/는 이/가 을/를 과/와 으로/로 이에요/예요. English strings just use `{name}`.
import { en } from "./en";

export type Lang = "ko" | "en";
export type LangPref = Lang | "system";
const KEY = "strata.lang";

function systemLang(): Lang {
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
      const tail = w.slice(0, i + 1).toLowerCase();
      if (/(l|le)$/.test(tail)) return "rieul";
      if (/(m|n|ng|b|p|k|t|ck|ic|d|g)$/.test(tail)) return "other";
      return "none";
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
