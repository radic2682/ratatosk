import { getLang, t } from "../i18n";

/** "방금", "5분 전", "어제" … from unix seconds. */
export function relTime(unix: number, now = Date.now() / 1000): string {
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
