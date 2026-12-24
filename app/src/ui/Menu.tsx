// Our own context/popup menu: rendered in a portal at a point or under an
// anchor, kept inside the window, fully keyboard driven (arrows, Home/End,
// Enter/Space, Esc, type-ahead), and closes on outside click or blur.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronRight } from "lucide-react";
import { cx } from "./util";

export type MenuItem =
  | {
      kind?: "item";
      label: string;
      icon?: ReactNode;
      /** A small picture before the label, shown with the check mark (graph themes). */
      swatch?: ReactNode;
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
  | {
      /** Opens a second menu beside this one (hover, →, Enter or a click). */
      kind: "sub";
      label: string;
      icon?: ReactNode;
      disabled?: boolean;
      tip?: string;
      read?: boolean;
      items: MenuItem[];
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

const PAD = 6;
/** How long the pointer may stray over another item on its way into a submenu. */
const SUB_DELAY = 160;

const enabled = (items: MenuItem[]) => items.map((it, i) => (it.kind === "sep" || it.kind === "header" || it.disabled ? -1 : i)).filter((i) => i >= 0);

/** Arrows, Home/End and type-ahead over one list: the new position, null for no match, undefined for other keys. */
function moveKey(e: React.KeyboardEvent, items: MenuItem[], cur: number, typed: { text: string; at: number }): number | null | undefined {
  const actionable = enabled(items);
  const at = actionable.indexOf(cur);
  if (e.key === "ArrowDown") return actionable[(at + 1) % actionable.length];
  if (e.key === "ArrowUp") return actionable[(at - 1 + actionable.length) % actionable.length];
  if (e.key === "Home") return actionable[0];
  if (e.key === "End") return actionable[actionable.length - 1];
  if (e.key.length !== 1 || e.key === " " || e.ctrlKey || e.metaKey) return undefined;
  const now = Date.now();
  typed.text = (now - typed.at < 700 ? typed.text : "") + e.key.toLowerCase();
  typed.at = now;
  const hit = actionable.find((i) => {
    const it = items[i];
    return it.kind !== "sep" && it.kind !== "header" && it.label.toLowerCase().startsWith(typed.text);
  });
  return hit ?? null;
}

interface SubState {
  index: number;
  /** The parent item's box, to sit beside it. */
  anchor: DOMRect;
  cur: number;
  /** Opened by keyboard or click: the submenu takes the focus. */
  focus: boolean;
}

export function Menu({ state, onClose }: { state: MenuState; onClose: () => void }) {
  const hintId = useId();
  const ref = useRef<HTMLDivElement>(null);
  const subRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: state.x, top: state.y });
  const [cur, setCur] = useState(() => enabled(state.items)[0] ?? -1);
  const [sub, setSub] = useState<SubState | null>(null);
  const [subPos, setSubPos] = useState({ left: 0, top: 0 });
  const typed = useRef({ text: "", at: 0 });
  const timer = useRef(0);
  const stay = () => window.clearTimeout(timer.current);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setSub(null);
    const r = el.getBoundingClientRect();
    setPos({
      left: Math.max(PAD, Math.min(state.x, innerWidth - r.width - PAD)),
      top: state.y + r.height > innerHeight - PAD ? Math.max(PAD, state.y - r.height) : state.y,
    });
    el.focus();
  }, [state]);

  // Beside the parent item, level with it; to the left when the right edge is too near.
  const anchor = sub?.anchor;
  useLayoutEffect(() => {
    const el = subRef.current;
    if (!el || !anchor) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const right = anchor.right + 4;
    setSubPos({
      left: right + w <= innerWidth - PAD ? right : Math.max(PAD, anchor.left - w - 4),
      // 7px: the menu's padding and border, so the first item lines up with the parent item.
      top: Math.max(PAD, Math.min(anchor.top - 7, innerHeight - h - PAD)),
    });
  }, [anchor]);
  useEffect(() => {
    if (sub?.focus) subRef.current?.focus();
  }, [sub?.anchor, sub?.focus]);

  const close = useCallback(() => {
    onClose();
    state.returnFocus?.focus?.();
  }, [onClose, state.returnFocus]);

  useEffect(() => {
    const down = (e: MouseEvent) => {
      const at = e.target as Node;
      if (ref.current && !ref.current.contains(at) && !subRef.current?.contains(at)) onClose();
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

  const openSub = (i: number, focus: boolean) => {
    stay();
    const it = state.items[i];
    const el = ref.current?.querySelector<HTMLElement>(`[data-i="${i}"]`);
    if (!el || it?.kind !== "sub" || it.disabled) return;
    setCur(i);
    setSub({ index: i, anchor: el.getBoundingClientRect(), cur: enabled(it.items)[0] ?? -1, focus });
  };
  const closeSub = () => {
    stay();
    setSub(null);
    ref.current?.focus();
  };

  const choose = (it: MenuItem | undefined) => {
    if (!it || it.kind === "sep" || it.kind === "header" || it.kind === "sub" || it.disabled) return;
    onClose();
    state.returnFocus?.focus?.();
    it.onSelect();
  };

  /** Pointer over an item of the first menu. */
  const hover = (i: number) => {
    const it = state.items[i];
    if (it.kind === "sep" || it.kind === "header" || it.disabled) return;
    stay();
    const go = () => {
      setCur(i);
      if (it.kind === "sub") {
        if (sub?.index !== i) openSub(i, false);
      } else if (sub) closeSub();
    };
    if (sub && sub.index !== i) timer.current = window.setTimeout(go, SUB_DELAY);
    else go();
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    const it = state.items[cur];
    const next = moveKey(e, state.items, cur, typed.current);
    if (next !== undefined) {
      stay();
      if (next !== null) {
        setCur(next);
        setSub(null);
      }
    } else if (it?.kind === "sub" && (e.key === "ArrowRight" || e.key === "Enter" || e.key === " ")) openSub(cur, true);
    else if (e.key === "Enter" || e.key === " ") choose(it);
    else if (e.key === "Escape" && sub) closeSub();
    else if (e.key === "Escape" || e.key === "Tab") close();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  const subItem = sub ? state.items[sub.index] : undefined;
  const subItems = subItem?.kind === "sub" ? subItem.items : [];

  const onSubKey = (e: React.KeyboardEvent) => {
    if (!sub || e.nativeEvent.isComposing) return;
    const next = moveKey(e, subItems, sub.cur, typed.current);
    if (next !== undefined) {
      if (next !== null) setSub({ ...sub, cur: next });
    } else if (e.key === "Enter" || e.key === " ") choose(subItems[sub.cur]);
    else if (e.key === "ArrowLeft" || e.key === "Escape") closeSub();
    else if (e.key === "Tab") close();
    else if (e.key !== "ArrowRight") return;
    e.preventDefault();
    e.stopPropagation();
  };

  const list = (items: MenuItem[], at: number, idBase: string, onHover: (i: number) => void, onClick: (i: number) => void) =>
    items.map((it, i) => {
      if (it.kind === "sep") return <div key={i} className="menu-sep" role="separator" />;
      if (it.kind === "header") return <div key={i} className="menu-h">{it.label}</div>;
      const leaf = it.kind === "sub" ? undefined : it;
      return (
        <button
          key={i}
          data-i={i}
          type="button"
          role={leaf?.checked === undefined ? "menuitem" : "menuitemcheckbox"}
          aria-checked={leaf?.checked}
          aria-haspopup={leaf ? undefined : "menu"}
          aria-expanded={leaf ? undefined : sub?.index === i}
          className={cx("menu-i", i === at && "cur", leaf?.danger && "danger", leaf?.hint && "hinted")}
          aria-label={leaf?.hint ? it.label : undefined}
          aria-describedby={leaf?.hint ? `${idBase}${i}` : undefined}
          disabled={it.disabled}
          data-tip={it.tip}
          onMouseEnter={() => onHover(i)}
          onClick={() => onClick(i)}
        >
          <span className="menu-ic">{leaf?.checked ? <Check size={13} /> : it.icon}</span>
          {leaf?.swatch}
          {leaf?.hint ? (
            <span className="menu-col">
              <span className="menu-t">{it.label}</span>
              <span className="menu-hint" id={`${idBase}${i}`}>
                {leaf.hint}
              </span>
            </span>
          ) : (
            <span className="menu-t">{it.label}</span>
          )}
          {leaf?.kbd && <kbd className="menu-kbd">{leaf.kbd}</kbd>}
          {!leaf && <ChevronRight size={13} className="menu-chev" aria-hidden="true" />}
        </button>
      );
    });

  return createPortal(
    <>
      <div ref={ref} className="menu ctx-menu" role="menu" tabIndex={-1} style={{ left: pos.left, top: pos.top }} onKeyDown={onKey} onContextMenu={(e) => e.preventDefault()}>
        {list(state.items, cur, hintId, hover, (i) => (state.items[i].kind === "sub" ? openSub(i, true) : choose(state.items[i])))}
      </div>
      {sub && subItem?.kind === "sub" && (
        <div
          ref={subRef}
          className="menu ctx-menu sub-menu"
          role="menu"
          aria-label={subItem.label}
          tabIndex={-1}
          style={{ left: subPos.left, top: subPos.top }}
          onKeyDown={onSubKey}
          onMouseEnter={() => {
            stay();
            setCur(sub.index);
          }}
          onContextMenu={(e) => e.preventDefault()}
        >
          {list(
            subItems,
            sub.cur,
            `${hintId}s`,
            (i) => {
              const it = subItems[i];
              if (it.kind !== "sep" && it.kind !== "header" && !it.disabled) setSub({ ...sub, cur: i, focus: false });
            },
            (i) => choose(subItems[i]),
          )}
        </div>
      )}
    </>,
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
