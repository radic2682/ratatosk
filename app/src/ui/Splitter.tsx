// Draggable divider between two panes. Drag, arrow keys (16px steps) or
// double-click to reset. The owner keeps the width; this only reports it.
import { useRef } from "react";
import { cx } from "./util";

export function Splitter({
  value,
  min,
  max,
  onChange,
  onCommit,
  onReset,
  label,
  tip,
  invert = false,
  className,
}: {
  value: number;
  min: number;
  max: number;
  onChange: (v: number) => void;
  onCommit: (v: number) => void;
  onReset: () => void;
  label: string;
  tip: string;
  /** True when dragging left makes the pane wider (pane is on the right). */
  invert?: boolean;
  className?: string;
}) {
  const last = useRef(value);
  const clamp = (v: number) => Math.round(Math.max(min, Math.min(max, v)));

  const down = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    el.setPointerCapture(e.pointerId);
    const x0 = e.clientX;
    const v0 = value;
    last.current = value;
    el.classList.add("dragging");
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - x0;
      last.current = clamp(v0 + (invert ? -dx : dx));
      onChange(last.current);
    };
    const up = () => {
      el.classList.remove("dragging");
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      onCommit(last.current);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };

  const key = (e: React.KeyboardEvent) => {
    let d = 0;
    if (e.key === "ArrowLeft") d = -16;
    else if (e.key === "ArrowRight") d = 16;
    else return;
    e.preventDefault();
    const v = clamp(value + (invert ? -d : d));
    onChange(v);
    onCommit(v);
  };

  return (
    <div
      className={cx("splitter", className)}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      data-tip={tip}
      onPointerDown={down}
      onKeyDown={key}
      onDoubleClick={onReset}
    />
  );
}
