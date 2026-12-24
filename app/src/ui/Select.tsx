// Our own select control (never the native element): a button that opens the shared menu with the options.
import type { ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { useMenu } from "./Menu";
import { cx } from "./util";

export interface SelectOption<T extends string> {
  value: T;
  label: string;
  hint?: string;
  /** A small picture before the label, in the list and on the closed control. */
  swatch?: ReactNode;
}

export function Select<T extends string>({
  value,
  options,
  onChange,
  label,
  className,
  disabled,
}: {
  value: T;
  options: SelectOption<T>[];
  onChange: (v: T) => void;
  /** Accessible name (the visible text is the current option). */
  label: string;
  className?: string;
  disabled?: boolean;
}) {
  const menu = useMenu();
  const cur = options.find((o) => o.value === value);
  return (
    <>
      <button
        type="button"
        className={cx("select", className)}
        aria-haspopup="listbox"
        aria-label={`${label}: ${cur?.label ?? value}`}
        disabled={disabled}
        onClick={(e) => menu.openAt(e.currentTarget, options.map((o) => ({ label: o.label, tip: o.hint, swatch: o.swatch, checked: o.value === value, onSelect: () => onChange(o.value) })))}
        onKeyDown={(e) => {
          // Alt+↑/↓ belong to the row (reorder); plain ↑/↓ step through the options.
          if (e.altKey || (e.key !== "ArrowDown" && e.key !== "ArrowUp")) return;
          e.preventDefault();
          e.stopPropagation();
          const i = options.findIndex((o) => o.value === value);
          const n = options[Math.max(0, Math.min(options.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))];
          if (n) onChange(n.value);
        }}
      >
        {cur?.swatch}
        <span className="select-t">{cur?.label ?? value}</span>
        <ChevronDown size={12} className="select-cv" />
      </button>
      {menu.node}
    </>
  );
}
