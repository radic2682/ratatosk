// First-run tour: the steps (data) and the pure rules for which to show and where the card goes.
// The overlay is app/Tour.tsx. To add a step: put `data-tour="name"` on the element (or use a
// `css:` selector), add the step here, and its text to i18n/en.ts.
import { t } from "../i18n";

export type TourSide = "top" | "bottom" | "left" | "right";
export type TourPlacement = "auto" | TourSide;

export interface TourStep {
  id: string;
  /**
   * What to point at: a `data-tour` name, or (prefixed with "css:") a selector for elements
   * this module may not tag, like the graph's chips. The first visible match wins.
   */
  target: string;
  title: string;
  /** Body text; `{k:Ctrl+P}` renders as a key cap. */
  body: string;
  placement?: TourPlacement;
}

/** Steps in order. Built per call so the text follows the current language. */
export function tourSteps(): TourStep[] {
  return [
    {
      id: "hosts",
      target: "hosts",
      title: t("서버에 연결"),
      body: t("~/.ssh/config의 서버를 누르거나 주소를 입력합니다. 서버 없이 먼저 보려면 예제 저장소로 둘러보세요."),
      placement: "right",
    },
    {
      id: "graph",
      target: "css:.graph-pane .graph .grows",
      title: t("커밋 그래프"),
      body: t("브랜치와 커밋을 한눈에 봅니다. 커밋을 누르면 오른쪽 칸에 커밋 정보와 바뀐 파일이 나옵니다."),
      placement: "right",
    },
    {
      id: "chips",
      target: "css:.graph-pane .graph .grow .c-ref .ref:not(.more)",
      title: t("브랜치와 태그"),
      body: t("칩은 그 커밋을 가리키는 브랜치와 태그입니다. 구름 표시는 원격 브랜치도 같은 커밋에 있다는 뜻입니다."),
      placement: "bottom",
    },
    {
      id: "changes",
      target: "changes",
      title: t("작업 중인 변경"),
      body: t("바뀐 파일을 누르면 바뀐 내용이 나옵니다. 스테이징한 파일만 커밋에 들어가고, 부분이나 줄 단위로도 고를 수 있습니다."),
      placement: "left",
    },
    {
      id: "commit",
      target: "commit",
      title: t("커밋"),
      body: t("메시지를 쓰고 {k:Ctrl+Enter}로 커밋합니다. Amend와 Signed-off-by도 여기서 고릅니다."),
      placement: "left",
    },
    {
      id: "sync",
      target: "sync",
      title: "Fetch, Pull, Push",
      body: t("원격과 커밋을 주고받습니다. 숫자는 받을 커밋과 올릴 커밋 수이고, 옆의 작은 화살표에서 방식을 고릅니다."),
      placement: "bottom",
    },
    {
      id: "menu",
      target: "app-menu",
      title: t("메뉴와 명령 찾기"),
      body: t("어디서든 오른쪽 클릭하면 그 자리에서 할 수 있는 일이 나옵니다. {k:Ctrl+P}로 모든 명령을 찾고, 설정과 이 안내는 이 메뉴에 있습니다."),
      placement: "auto",
    },
  ];
}

export type TourMode = "auto" | "manual";

/**
 * Which steps to show, in order.
 * - Steps whose target isn't on screen are skipped (the connect screen has no graph).
 * - `auto` (first launch, first repo): only steps not seen yet, so opening a repo later shows
 *   the repo steps once without repeating the connect step.
 * - `manual` (menu): every step that is on screen.
 */
export function planTour(steps: readonly TourStep[], isPresent: (s: TourStep) => boolean, seen: readonly string[], mode: TourMode): TourStep[] {
  return steps.filter((s) => (mode === "manual" || !seen.includes(s.id)) && isPresent(s));
}

/** Auto start needs at least one unseen step on screen and the tour not turned off. */
export function shouldAutoStart(plan: readonly TourStep[], dismissed: boolean): boolean {
  return !dismissed && plan.length > 0;
}

/** Seen list after a run: finishing marks what was shown; skipping turns the auto tour off. */
export function afterRun(seen: readonly string[], shown: readonly string[], skipped: boolean): { seen: string[]; dismissed: boolean } {
  return { seen: [...new Set([...seen, ...shown])], dismissed: skipped };
}

/** Splits a body into text and `{k:…}` key caps. */
export function bodyParts(body: string): { text: string; key: boolean }[] {
  return body
    .split(/(\{k:[^}]+\})/)
    .filter(Boolean)
    .map((p) => (p.startsWith("{k:") && p.endsWith("}") ? { text: p.slice(3, -1), key: true } : { text: p, key: false }));
}

// ───────────── placement ─────────────

export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Card to window edge. */
export const TOUR_EDGE = 12;
/** Hole margin around the target. */
export const TOUR_HOLE_PAD = 6;
/** Hole to card (the arrow sits here). */
export const TOUR_GAP = 14;
const ARROW_EDGE = 18;

/** Hole to window edge, so the 1.5px ring drawn outside the hole stays on screen. */
export const TOUR_HOLE_EDGE = 2;

/** Target rounded to whole pixels plus the margin. With the window size, kept inside the window
 *  (a title-bar button touches the top edge, and its ring would be cut off). */
export function holeRect(target: Rect, vw?: number, vh?: number): Rect {
  let left = Math.round(target.left) - TOUR_HOLE_PAD;
  let top = Math.round(target.top) - TOUR_HOLE_PAD;
  let right = Math.round(target.left + target.width) + TOUR_HOLE_PAD;
  let bottom = Math.round(target.top + target.height) + TOUR_HOLE_PAD;
  if (vw !== undefined && vh !== undefined) {
    left = Math.max(left, TOUR_HOLE_EDGE);
    top = Math.max(top, TOUR_HOLE_EDGE);
    right = Math.min(right, vw - TOUR_HOLE_EDGE);
    bottom = Math.min(bottom, vh - TOUR_HOLE_EDGE);
  }
  return { left, top, width: right - left, height: bottom - top };
}

export function rectVisible(r: Rect, vw: number, vh: number): boolean {
  return r.width > 0 && r.height > 0 && r.left < vw && r.top < vh && r.left + r.width > 0 && r.top + r.height > 0;
}

/** Part of `r` inside the window (a tall list is clipped to what's on screen). */
export function clipRect(r: Rect, vw: number, vh: number): Rect {
  const left = Math.max(0, r.left);
  const top = Math.max(0, r.top);
  const right = Math.min(vw, r.left + r.width);
  const bottom = Math.min(vh, r.top + r.height);
  return { left, top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

export interface CardPlace {
  left: number;
  top: number;
  /** Side of the hole the card is on; null = centred (no target). */
  side: TourSide | null;
  /** Arrow offset inside the card along that side. */
  arrow: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

function overlaps(a: Rect, b: Rect): boolean {
  return a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;
}

/**
 * Where the card goes. It never covers the hole: the preferred side first, then
 * bottom → top → right → left; a target too big for any side gets the card on the
 * side with the most room, pushed inside the window.
 */
export function placeCard(target: Rect | null, card: { width: number; height: number }, vw: number, vh: number, placement: TourPlacement = "auto"): CardPlace {
  const maxLeft = Math.max(TOUR_EDGE, vw - TOUR_EDGE - card.width);
  const maxTop = Math.max(TOUR_EDGE, vh - TOUR_EDGE - card.height);
  if (!target) return { left: clamp(Math.round((vw - card.width) / 2), TOUR_EDGE, maxLeft), top: clamp(Math.round((vh - card.height) / 2), TOUR_EDGE, maxTop), side: null, arrow: 0 };
  const hole = holeRect(target);
  const cx = hole.left + hole.width / 2;
  const cy = hole.top + hole.height / 2;
  const room: Record<TourSide, number> = {
    bottom: vh - TOUR_EDGE - (hole.top + hole.height + TOUR_GAP),
    top: hole.top - TOUR_GAP - TOUR_EDGE,
    right: vw - TOUR_EDGE - (hole.left + hole.width + TOUR_GAP),
    left: hole.left - TOUR_GAP - TOUR_EDGE,
  };
  const need = (s: TourSide) => (s === "top" || s === "bottom" ? card.height : card.width);
  const order: TourSide[] = ["bottom", "top", "right", "left"];
  const pref = placement === "auto" ? order : [placement, ...order.filter((s) => s !== placement)];
  const side = pref.find((s) => room[s] >= need(s)) ?? [...order].sort((a, b) => room[b] - need(b) - (room[a] - need(a)))[0];
  let out: CardPlace;
  if (side === "bottom" || side === "top") {
    const left = clamp(Math.round(cx - card.width / 2), TOUR_EDGE, maxLeft);
    const top = side === "bottom" ? hole.top + hole.height + TOUR_GAP : hole.top - TOUR_GAP - card.height;
    out = { left, top: clamp(top, TOUR_EDGE, maxTop), side, arrow: clamp(Math.round(cx - left), ARROW_EDGE, Math.max(ARROW_EDGE, card.width - ARROW_EDGE)) };
  } else {
    const top = clamp(Math.round(cy - card.height / 2), TOUR_EDGE, maxTop);
    const left = side === "right" ? hole.left + hole.width + TOUR_GAP : hole.left - TOUR_GAP - card.width;
    out = { left: clamp(left, TOUR_EDGE, maxLeft), top, side, arrow: clamp(Math.round(cy - top), ARROW_EDGE, Math.max(ARROW_EDGE, card.height - ARROW_EDGE)) };
  }
  // Nothing fits and clamping pushed the card onto the hole: centre it in the window instead
  // of hiding the target (a hole as big as the window).
  if (overlaps({ ...out, width: card.width, height: card.height }, hole)) return { ...placeCard(null, card, vw, vh), side: null };
  return out;
}
