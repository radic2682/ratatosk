// One tooltip layer for the whole app. Any element with `data-tip` gets a
// tooltip after a short hover (or when Tab moves focus to it; not when a script does, e.g. a view
// that opens). Rendered fixed so pane
// overflow never clips it.
import { useEffect, useRef, useState } from "react";

interface Tip {
  text: string;
  kbd?: string;
  x: number;
  y: number;
  below: boolean;
}

export function TooltipLayer() {
  const [tip, setTip] = useState<Tip | null>(null);
  const timer = useRef<number | null>(null);
  const current = useRef<HTMLElement | null>(null);
  /** Focus moving now was moved by the Tab key. */
  const tabbing = useRef(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const [shift, setShift] = useState(0);

  useEffect(() => {
    const clear = () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
      current.current = null;
      setTip(null);
    };
    const show = (el: HTMLElement, delay: number) => {
      if (current.current === el) return;
      if (timer.current) clearTimeout(timer.current);
      current.current = el;
      timer.current = window.setTimeout(() => {
        if (!el.isConnected || current.current !== el) return;
        const text = el.dataset.tip;
        if (!text) return;
        const r = el.getBoundingClientRect();
        const below = r.top < 60 || el.dataset.tipPos === "below";
        setShift(0);
        setTip({ text, kbd: el.dataset.tipKbd, x: r.left + r.width / 2, y: below ? r.bottom + 6 : r.top - 6, below });
      }, delay);
    };
    const over = (e: MouseEvent) => {
      const el = (e.target as HTMLElement | null)?.closest?.("[data-tip]") as HTMLElement | null;
      if (!el) {
        if (current.current) clear();
        return;
      }
      show(el, tip ? 60 : 500);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      tabbing.current = true;
      window.setTimeout(() => (tabbing.current = false), 0);
    };
    const focus = (e: FocusEvent) => {
      const el = e.target as HTMLElement;
      if (tabbing.current && el?.dataset?.tip && el.matches(":focus-visible")) show(el, 200);
    };
    window.addEventListener("keydown", key, true);
    window.addEventListener("mouseover", over);
    window.addEventListener("focusin", focus);
    window.addEventListener("focusout", clear);
    window.addEventListener("mousedown", clear, true);
    window.addEventListener("scroll", clear, true);
    window.addEventListener("keydown", clear);
    return () => {
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("mouseover", over);
      window.removeEventListener("focusin", focus);
      window.removeEventListener("focusout", clear);
      window.removeEventListener("mousedown", clear, true);
      window.removeEventListener("scroll", clear, true);
      window.removeEventListener("keydown", clear);
    };
  }, [tip]);

  // Keep the box inside the window.
  useEffect(() => {
    if (!tip || !boxRef.current) return;
    const r = boxRef.current.getBoundingClientRect();
    const pad = 8;
    if (r.left < pad) setShift(pad - r.left);
    else if (r.right > innerWidth - pad) setShift(innerWidth - pad - r.right);
  }, [tip]);

  if (!tip) return null;
  return (
    <div
      ref={boxRef}
      className="tooltip"
      role="tooltip"
      style={{
        left: tip.x + shift,
        top: tip.y,
        transform: `translate(-50%, ${tip.below ? "0" : "-100%"})`,
      }}
    >
      {tip.text}
      {tip.kbd && <kbd>{tip.kbd}</kbd>}
    </div>
  );
}
