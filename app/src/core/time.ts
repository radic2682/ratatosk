import { getLang, t } from "../i18n";
import { getPrefs } from "./prefs";

/**
 * A commit's date in the user's chosen format (설정 → 그래프 → 날짜): relative ("5분 전")
 * or a short absolute stamp ("14:03" today, "11-15" this year, "2025-03-02" before).
 */
export function relTime(unix: number, now = Date.now() / 1000): string {
  return getPrefs().dateFormat === "absolute" ? shortAbsTime(unix, now) : agoTime(unix, now);
}

/** Short absolute date that fits the graph's date column. */
export function shortAbsTime(unix: number, now = Date.now() / 1000): string {
  const d = new Date(unix * 1000);
  const n = new Date(now * 1000);
  const p = (x: number) => String(x).padStart(2, "0");
  if (d.toDateString() === n.toDateString()) return `${p(d.getHours())}:${p(d.getMinutes())}`;
  if (d.getFullYear() === n.getFullYear()) return `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** "방금", "5분 전", "어제" … from unix seconds, whatever the date setting (recent lists). */
export function agoTime(unix: number, now = Date.now() / 1000): string {
  const s = Math.max(0, now - unix);
  if (s < 60) return t("방금");
  const m = Math.floor(s / 60);
  if (m < 60) return t("{n}분 전", { n: m });
  const h = Math.floor(m / 60);
  if (h < 24) return t("{n}시간 전", { n: h });
  const d = Math.floor(h / 24);
  if (d === 1) return t("어제");
  if (d < 7) return t("{n}일 전", { n: d });
  if (d < 30) return t("{n}주 전", { n: Math.floor(d / 7) });
  if (d < 365) return t("{n}개월 전", { n: Math.floor(d / 30) });
  return t("{n}년 전", { n: Math.floor(d / 365) });
}

export function absTime(unix: number): string {
  const d = new Date(unix * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function fmtNum(n: number): string {
  return n.toLocaleString(getLang() === "ko" ? "ko-KR" : "en-US");
}
