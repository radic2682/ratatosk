// Our own context/popup menu: rendered in a portal at a point or under an
// anchor, kept inside the window, fully keyboard driven (arrows, Home/End,
// Enter/Space, Esc, type-ahead), and closes on outside click or blur.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check } from "lucide-react";
import { cx } from "./util";

export type MenuItem =
  | {
      kind?: "item";
      label: string;
      icon?: ReactNode;
      kbd?: string;
      danger?: boolean;
      disabled?: boolean;
      /** Shown as a tooltip, e.g. why it is disabled. */
      tip?: string;
      /** A short second line saying what the item does. */
      hint?: string;
      checked?: boolean;
      /** Stays in a read-only tab's menu (core/viewMode.ts); every other item is left out there. */
      read?: boolean;
      onSelect: () => void;
    }
  | { kind: "sep" }
  | { kind: "header"; label: string };

export interface MenuState {
  x: number;
  y: number;
  items: MenuItem[];
  /** Element to return focus to on close. */
  returnFocus?: HTMLElement | null;
}

export function Menu({ state, onClose }: { state: MenuState; onClose: () => void }) {
  const hintId = useId();
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: state.x, top: state.y });
  const actionable = state.items.map((it, i) => (it.kind === "sep" || it.kind === "header" || it.disabled ? -1 : i)).filter((i) => i >= 0);
  const [cur, setCur] = useState(actionable[0] ?? -1);
  const typed = useRef({ text: "", at: 0 });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const pad = 6;
    setPos({
      left: Math.max(pad, Math.min(state.x, innerWidth - r.width - pad)),
      top: state.y + r.height > innerHeight - pad ? Math.max(pad, state.y - r.height) : state.y,
    });
    el.focus();
  }, [state]);

  const close = useCallback(() => {
    onClose();
    state.returnFocus?.focus?.();
  }, [onClose, state.returnFocus]);

  useEffect(() => {
    const down = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const blur = () => onClose();
    window.addEventListener("mousedown", down, true);
    window.addEventListener("blur", blur);
    window.addEventListener("resize", blur);
    return () => {
      window.removeEventListener("mousedown", down, true);
      window.removeEventListener("blur", blur);
      window.removeEventListener("resize", blur);
    };
  }, [onClose]);

  const choose = (i: number) => {
    const it = state.items[i];
    if (!it || it.kind === "sep" || it.kind === "header" || it.disabled) return;
    onClose();
    state.returnFocus?.focus?.();
    it.onSelect();
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    const at = actionable.indexOf(cur);
    if (e.key === "ArrowDown") setCur(actionable[(at + 1) % actionable.length]);
    else if (e.key === "ArrowUp") setCur(actionable[(at - 1 + actionable.length) % actionable.length]);
    else if (e.key === "Home") setCur(actionable[0]);
    else if (e.key === "End") setCur(actionable[actionable.length - 1]);
    else if (e.key === "Enter" || e.key === " ") choose(cur);
    else if (e.key === "Escape" || e.key === "Tab") close();
    else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
      const now = Date.now();
      typed.current = { text: (now - typed.current.at < 700 ? typed.current.text : "") + e.key.toLowerCase(), at: now };
      const hit = actionable.find((i) => {
        const it = state.items[i];
        return it.kind !== "sep" && it.kind !== "header" && it.label.toLowerCase().startsWith(typed.current.text);
      });
      if (hit !== undefined) setCur(hit);
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };

  return createPortal(
    <div ref={ref} className="menu ctx-menu" role="menu" tabIndex={-1} style={{ left: pos.left, top: pos.top }} onKeyDown={onKey} onContextMenu={(e) => e.preventDefault()}>
      {state.items.map((it, i) => {
        if (it.kind === "sep") return <div key={i} className="menu-sep" role="separator" />;
        if (it.kind === "header") return <div key={i} className="menu-h">{it.label}</div>;
        return (
          <button
            key={i}
            type="button"
            role={it.checked === undefined ? "menuitem" : "menuitemcheckbox"}
            aria-checked={it.checked}
            className={cx("menu-i", i === cur && "cur", it.danger && "danger", it.hint && "hinted")}
            aria-label={it.hint ? it.label : undefined}
            aria-describedby={it.hint ? `${hintId}${i}` : undefined}
            disabled={it.disabled}
            data-tip={it.tip}
            onMouseEnter={() => !it.disabled && setCur(i)}
            onClick={() => choose(i)}
          >
            <span className="menu-ic">{it.checked ? <Check size={13} /> : it.icon}</span>
            {it.hint ? (
              <span className="menu-col">
                <span className="menu-t">{it.label}</span>
                <span className="menu-hint" id={`${hintId}${i}`}>
                  {it.hint}
                </span>
              </span>
            ) : (
              <span className="menu-t">{it.label}</span>
            )}
            {it.kbd && <kbd className="menu-kbd">{it.kbd}</kbd>}
          </button>
        );
      })}
    </div>,
    document.body,
  );
}

/** Holds one open menu. `open(e, items)` from a contextmenu/click handler; render `node`. */
export function useMenu() {
  const [state, setState] = useState<MenuState | null>(null);
  const open = useCallback((e: { clientX: number; clientY: number; preventDefault?: () => void; currentTarget?: EventTarget | null }, items: MenuItem[]) => {
    e.preventDefault?.();
    const target = (e.currentTarget as HTMLElement | null) ?? (document.activeElement as HTMLElement | null);
    let { clientX: x, clientY: y } = e;
    // Keyboard (Shift+F10 / menu key) gives 0,0: open under the element instead.
    if (!x && !y && target?.getBoundingClientRect) {
      const r = target.getBoundingClientRect();
      x = r.left + 12;
      y = r.bottom;
    }
    setState({ x, y, items, returnFocus: target });
  }, []);
  const openAt = useCallback((el: HTMLElement, items: MenuItem[]) => {
    const r = el.getBoundingClientRect();
    setState({ x: r.left, y: r.bottom + 4, items, returnFocus: el });
  }, []);
  const close = useCallback(() => setState(null), []);
  const node = state ? <Menu state={state} onClose={close} /> : null;
  return { open, openAt, close, node, isOpen: !!state };
}
