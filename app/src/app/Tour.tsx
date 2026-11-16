// First-run tour: a spotlight on one element and a card beside it (adapted from IWAE's TourHost).
// It only explains: clicks on the dimmed page and the hole are swallowed. Esc skips, → / Enter
// go on, ← goes back. Motion is opacity and the hole sliding, both off with reduced motion.
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { readJson, writeJson } from "../core/storage";
import { afterRun, bodyParts, clipRect, holeRect, placeCard, planTour, rectVisible, shouldAutoStart, tourSteps, type Rect, type TourMode, type TourStep } from "../core/tour";
import { t } from "../i18n";
import { onAppRequest } from "./appEvents";

export const TOUR_KEY = "ratatosk.tour";
interface TourState {
  seen: string[];
  /** Skipped once: the tour no longer starts by itself (the menu still opens it). */
  dismissed: boolean;
}
const readState = (): TourState => {
  const s = readJson<Partial<TourState>>(TOUR_KEY, {});
  return { seen: Array.isArray(s.seen) ? s.seen.filter((x) => typeof x === "string") : [], dismissed: s.dismissed === true };
};

/** First visible element for a step target (`data-tour` name or `css:` selector). */
export function findTarget(target: string): HTMLElement | null {
  const sel = target.startsWith("css:") ? target.slice(4) : `[data-tour="${target}"]`;
  let all: HTMLElement[];
  try {
    all = [...document.querySelectorAll<HTMLElement>(sel)];
  } catch {
    return null;
  }
  return all.find((el) => !el.closest("[hidden],[inert]") && rectVisible(el.getBoundingClientRect(), innerWidth, innerHeight)) ?? null;
}
const present = (s: TourStep) => findTarget(s.target) !== null;
/** Something else has the user's attention (a dialog, a menu, an ssh prompt). */
const busyScreen = () => !!document.querySelector(".scrim, .ctx-menu, .menu, .tour-layer");

const toRect = (el: HTMLElement): Rect => {
  const b = el.getBoundingClientRect();
  return clipRect({ left: b.left, top: b.top, width: b.width, height: b.height }, innerWidth, innerHeight);
};
const same = (a: Rect | null, b: Rect | null) => (a === null || b === null ? a === b : a.left === b.left && a.top === b.top && a.width === b.width && a.height === b.height);
const GUESS = { width: 320, height: 160 };
const TICK = 400;

function TourOverlay({ steps, onDone }: { steps: TourStep[]; onDone: (shown: string[], skipped: boolean) => void }) {
  const [i, setI] = useState(0);
  const [target, setTarget] = useState<Rect | null>(null);
  const [card, setCard] = useState(GUESS);
  const [view, setView] = useState({ w: innerWidth, h: innerHeight });
  const cardRef = useRef<HTMLDivElement>(null);
  const primary = useRef<HTMLButtonElement>(null);
  const dir = useRef<1 | -1>(1);
  const shown = useRef(new Set<string>());
  const lastHole = useRef<Rect | null>(null);
  const step = steps[i];

  const finish = useCallback((skipped: boolean) => onDone([...shown.current], skipped), [onDone]);
  const go = useCallback(
    (d: 1 | -1) => {
      dir.current = d;
      // Skip steps whose target went away since the tour started.
      for (let j = i + d; j >= 0 && j < steps.length; j += d) {
        if (present(steps[j])) return setI(j);
      }
      if (d === 1) finish(false);
    },
    [i, steps, finish],
  );

  // Measure the target on step change, resize, scroll, its own size changes, and now and then.
  useLayoutEffect(() => {
    let el: HTMLElement | null = null;
    let ro: ResizeObserver | null = null;
    const measure = () => {
      const found = findTarget(step.target);
      if (found !== el) {
        ro?.disconnect();
        el = found;
        if (found && typeof ResizeObserver !== "undefined") {
          ro = new ResizeObserver(measure);
          ro.observe(found);
        }
      }
      const r = found ? toRect(found) : null;
      setTarget((p) => (same(p, r) ? p : r));
      setView((p) => (p.w === innerWidth && p.h === innerHeight ? p : { w: innerWidth, h: innerHeight }));
    };
    measure();
    shown.current.add(step.id);
    addEventListener("resize", measure);
    addEventListener("scroll", measure, true);
    const id = setInterval(measure, TICK);
    return () => {
      removeEventListener("resize", measure);
      removeEventListener("scroll", measure, true);
      clearInterval(id);
      ro?.disconnect();
    };
  }, [step]);

  useLayoutEffect(() => {
    const el = cardRef.current;
    if (!el) return;
    const measure = () => {
      const width = el.offsetWidth;
      const height = el.offsetHeight;
      if (width && height) setCard((p) => (p.width === width && p.height === height ? p : { width, height }));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [i]);

  useEffect(() => {
    primary.current?.focus({ preventScroll: true });
  }, [i]);

  // Keys go to the tour while it is up (aria-modal); Tab stays inside the card.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      const inCard = e.target instanceof Node && !!cardRef.current?.contains(e.target);
      e.stopPropagation();
      e.stopImmediatePropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        finish(true);
      } else if (e.key === "ArrowRight" && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        go(1);
      } else if (e.key === "ArrowLeft" && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        go(-1);
      } else if (e.key === "Enter") {
        // A focused card button handles its own Enter (← on 이전, close on ×).
        if (!(inCard && e.target instanceof HTMLButtonElement)) {
          e.preventDefault();
          go(1);
        }
      } else if (e.key === "Tab") {
        const items = [...(cardRef.current?.querySelectorAll<HTMLElement>("button") ?? [])];
        if (!items.length) return;
        const at = items.indexOf(document.activeElement as HTMLElement);
        e.preventDefault();
        items[(at + (e.shiftKey ? items.length - 1 : 1)) % items.length].focus();
      } else if (!(inCard && e.key === " ")) {
        // Shortcuts behind the tour (Ctrl+P, Ctrl+W …) wait until it is closed.
        e.preventDefault();
      }
    };
    addEventListener("keydown", onKey, true);
    return () => removeEventListener("keydown", onKey, true);
  }, [go, finish]);

  if (target) lastHole.current = holeRect(target, view.w, view.h);
  const hole = lastHole.current;
  const place = placeCard(target, card, view.w, view.h, step.placement);
  const first = !steps.slice(0, i).some(present);
  const last = !steps.slice(i + 1).some(present);
  const swallow = (e: { stopPropagation: () => void }) => e.stopPropagation();

  return createPortal(
    <div
      className="tour-layer"
      onPointerDown={swallow}
      onClick={swallow}
      onDoubleClick={swallow}
      onWheel={swallow}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
      onMouseDown={(e) => {
        e.stopPropagation();
        if (!(e.target as HTMLElement).closest(".tour-card")) e.preventDefault();
      }}
    >
      {/* Swallows clicks below the title bar; the bar itself (window buttons, tabs, drag region) stays live. */}
      <div className="tour-block" />
      <div className="tour-dim" data-on={target ? undefined : ""} />
      {hole && <div className="tour-hole" data-on={target ? "" : undefined} style={{ width: hole.width, height: hole.height, transform: `translate(${hole.left}px, ${hole.top}px)` }} />}
      <div
        ref={cardRef}
        className="tour-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="tour-title"
        aria-describedby="tour-body"
        data-side={place.side ?? "center"}
        data-parity={i % 2}
        style={{ left: place.left, top: place.top, ["--tour-arrow" as string]: `${place.arrow}px` } as CSSProperties}
      >
        <button type="button" className="tour-x" aria-label={t("안내 닫기")} data-tip={t("안내 닫기")} data-tip-kbd="Esc" onClick={() => finish(true)}>
          <X size={14} />
        </button>
        <h2 id="tour-title" className="tour-title">
          {step.title}
        </h2>
        <p id="tour-body" className="tour-body">
          {bodyParts(step.body).map((p, k) => (p.key ? <kbd key={k}>{p.text}</kbd> : <Fragment key={k}>{p.text}</Fragment>))}
        </p>
        <div className="tour-foot">
          <span className="tour-count">
            {i + 1} / {steps.length}
          </span>
          <span className="flex1" />
          {!first && (
            <button type="button" className="btn" onClick={() => go(-1)}>
              {t("이전")}
            </button>
          )}
          <button ref={primary} type="button" className="btn primary" onClick={() => go(1)}>
            {last ? t("마치기") : t("다음")}
          </button>
        </div>
        {place.side && <span className="tour-arrow" aria-hidden="true" />}
        <div className="sr-only" role="status" aria-live="polite">{`${i + 1} / ${steps.length}, ${step.title}`}</div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * Decides when the tour shows. By itself: when unseen steps are on screen and nothing else is
 * open (first launch on the connect screen, then the repo steps the first time a repo opens),
 * until the user skips it once. From the menu: every step on screen, seen or not.
 */
export function TourHost({ enabled }: { enabled: boolean }) {
  const [run, setRun] = useState<{ steps: TourStep[]; mode: TourMode; n: number } | null>(null);
  const runRef = useRef(run);
  runRef.current = run;

  useEffect(
    () =>
      onAppRequest((r) => {
        if (r.kind !== "tour") return;
        // Let the menu that asked close first.
        setTimeout(() => {
          const steps = planTour(tourSteps(), present, [], "manual");
          if (steps.length) setRun((p) => ({ steps, mode: "manual", n: (p?.n ?? 0) + 1 }));
        }, 50);
      }),
    [],
  );

  useEffect(() => {
    if (!enabled) return;
    let lastKey = "";
    const id = setInterval(() => {
      if (runRef.current || busyScreen()) {
        lastKey = "";
        return;
      }
      const st = readState();
      const steps = planTour(tourSteps(), present, st.seen, "auto");
      if (!shouldAutoStart(steps, st.dismissed)) {
        lastKey = "";
        return;
      }
      // Start once the screen has settled (the same steps on two ticks in a row).
      const key = steps.map((s) => s.id).join(",");
      if (key === lastKey) setRun((p) => ({ steps, mode: "auto", n: (p?.n ?? 0) + 1 }));
      lastKey = key;
    }, 700);
    return () => clearInterval(id);
  }, [enabled]);

  const done = useCallback((shown: string[], skipped: boolean) => {
    const st = readState();
    const next = afterRun(st.seen, shown, skipped);
    writeJson(TOUR_KEY, { seen: next.seen, dismissed: st.dismissed || next.dismissed });
    setRun(null);
  }, []);

  if (!run) return null;
  return <TourOverlay key={run.n} steps={run.steps} onDone={done} />;
}
