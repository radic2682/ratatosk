// The diff of the file picked in the right panel (work-tree changes or a commit's files), over the
// graph pane, with side-by-side and inline modes (lazy chunk). Not modal: the panel stays usable
// beside it, and the history/blame/compare views open on top of it.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronUp, Columns2, Ellipsis, FileDiff as FileDiffIcon, Rows2, Space, WrapText, X } from "lucide-react";
import { readJson, writeJson } from "../core/storage";
import { splitPath } from "../core/text";
import { t } from "../i18n";
import { useMenu, type MenuItem } from "../ui/Menu";
import { IconButton } from "../ui/primitives";
import { cx } from "../ui/util";
import { DiffBody, MODE_KEY, WRAP_KEY, type DiffProps } from "./DiffView";
import { hasOpenOverlay } from "../ui/overlays";

export interface DiffPaneExtras {
  onClose: () => void;
  title?: string;
  /** Where the file stands, as a chip after the path. */
  state?: { label: string; tone: "unstaged" | "staged" | "conflict" | "commit"; tip?: string };
  /** File-level buttons (stage, discard, merge editor); `compact` asks for icons only. */
  actions?: (compact: boolean) => ReactNode;
  /** Previous / next file of the list the file came from. */
  nav?: { index: number; total: number; go: (step: -1 | 1) => void };
  /** Bumping this moves focus into the diff (opened from the keyboard). */
  focusNonce?: number;
}

const editable = (el: EventTarget | null) => el instanceof HTMLElement && (el.isContentEditable || el.matches("input, textarea, select"));

/** Same diff over the graph pane, with side-by-side and inline modes. */
export function DiffOverlay(p: DiffProps & DiffPaneExtras) {
  const [mode, setMode] = useState<"split" | "inline">(() => readJson<"split" | "inline">(MODE_KEY, "split"));
  const [wrap, setWrap] = useState(() => readJson<boolean>(WRAP_KEY, false));
  const ref = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLDivElement>(null);
  const { onClose, nav } = p;
  // The header gives way as the pane narrows, the path keeping its file name the longest:
  // under 860px the view names go to tooltips (1), under 740 the file buttons' names (2), under 660
  // the state chip is left out and the view options go into a ⋯ menu (3), under 480 the line
  // counts, the file counter and the leading icon are left out too (4). Long button names or a
  // squeezed file name can ask for a step earlier than that.
  const [width, setWidth] = useState(1000);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  const [extra, setExtra] = useState(0);
  const step = Math.min(4, (width < 480 ? 4 : width < 660 ? 3 : width < 740 ? 2 : width < 860 ? 1 : 0) + extra);
  const hasFile = !!p.diff;
  useLayoutEffect(() => setExtra(0), [width, p.path, hasFile, mode]);
  useLayoutEffect(() => {
    const head = headRef.current;
    if (!head || step >= 4) return;
    const name = head.querySelector(".dov-name")!;
    if (head.scrollWidth > head.clientWidth || (name.clientWidth < 140 && name.scrollWidth > name.clientWidth)) setExtra(extra + 1);
  });
  const narrow = step >= 1;
  const compact = step >= 2;
  const folded = step >= 3;
  const tiny = step >= 4;
  const more = useMenu();

  /** Focus the code (or the pane while it loads; the code takes it over once it is there). */
  const focusBody = useCallback(() => {
    const root = ref.current;
    if (!root) return;
    (root.querySelector<HTMLElement>(".diff-body") ?? root).focus({ preventScroll: true });
  }, []);

  const go = useCallback(
    (step: -1 | 1) => {
      if (!nav) return;
      const to = nav.index + step;
      if (to < 0 || to >= nav.total) return;
      // The code box is replaced with the next file's: keep focus in the pane meanwhile.
      if (document.activeElement?.classList.contains("diff-body")) ref.current?.focus({ preventScroll: true });
      nav.go(step);
    },
    [nav],
  );

  // Esc closes and Alt+↑/↓ steps through the files. Bubble phase, so menus, dialogs and the side
  // views (which cover this pane) handle their own keys first.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = ref.current;
      // A background tab keeps its pane mounted but hidden: only the shown one answers.
      if (e.isComposing || e.defaultPrevented || !el || el.closest("[hidden]")) return;
      if (hasOpenOverlay(".scrim, .ctx-menu") || el.parentElement?.querySelector(".sideview")) return;
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest(".term-panel")) return;
      if (e.key === "Escape" && !editable(target)) {
        e.preventDefault();
        onClose();
      } else if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        if (target !== document.body && !ref.current?.contains(target)) return;
        e.preventDefault();
        go(e.key === "ArrowUp" ? -1 : 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, go]);

  useEffect(() => {
    if (p.focusNonce) focusBody();
  }, [p.focusNonce, focusBody]);
  // The code arrived while the pane held focus: hand it to the code.
  useEffect(() => {
    if (document.activeElement === ref.current) focusBody();
  }, [p.diff, focusBody]);

  const pick = (m: "split" | "inline") => {
    setMode(m);
    writeJson(MODE_KEY, m);
  };
  const total = useMemo(() => {
    if (p.counts && p.counts.added !== null && p.counts.removed !== null) return { add: p.counts.added, del: p.counts.removed };
    const a = { add: 0, del: 0 };
    for (const h of p.diff?.hunks ?? []) for (const l of h.lines) l.kind === "add" ? a.add++ : l.kind === "remove" ? a.del++ : 0;
    return a;
  }, [p.diff, p.counts]);
  const sum = total.add + total.del;
  const nAdd = sum ? Math.round((5 * total.add) / sum) : 0;
  const nDel = sum ? Math.min(5 - nAdd, Math.round((5 * total.del) / sum)) : 0;
  const { dir, name } = splitPath(p.path);
  const oldPath = p.diff?.oldPath;
  /** Images, binaries, LFS pointers and empty diffs have no lines to lay out: no view options. */
  const noLines = !!p.diff && (p.diff.binary || !!p.diff.lfs || p.diff.hunks.length === 0);
  const toggleWrap = () => {
    setWrap(!wrap);
    writeJson(WRAP_KEY, !wrap);
  };
  const viewItems: MenuItem[] = [
    ...(noLines
      ? []
      : ([
          { label: t("나란히"), icon: <Columns2 size={14} />, checked: mode === "split", onSelect: () => pick("split") },
          { label: t("한 줄로"), icon: <Rows2 size={14} />, checked: mode === "inline", onSelect: () => pick("inline") },
        ] satisfies MenuItem[])),
    ...(!noLines && (p.onToggleWs || mode === "inline") ? ([{ kind: "sep" }] satisfies MenuItem[]) : []),
    ...(mode === "inline" && !noLines ? ([{ label: t("줄 바꿈"), icon: <WrapText size={14} />, checked: wrap, onSelect: toggleWrap }] satisfies MenuItem[]) : []),
    ...(p.onToggleWs ? ([{ label: t("공백 무시"), icon: <Space size={14} />, checked: !!p.ignoreWs, onSelect: p.onToggleWs }] satisfies MenuItem[]) : []),
  ];

  return (
    <div className="diff-pane" role="region" aria-label={p.title ?? t("바뀐 내용")} tabIndex={-1} ref={ref}>
      <div className={cx("dov-head", tiny && "tiny")} ref={headRef}>
        {!tiny && (
          <span className="dov-ic">
            <FileDiffIcon size={15} />
          </span>
        )}
        {/* The folder part gives way first, so the file name stays readable. */}
        <span className="dov-path selectable" data-tip={oldPath ? `${oldPath} → ${p.path}` : p.path}>
          {oldPath ? (
            <span className="dov-name">{`${oldPath} → ${p.path}`}</span>
          ) : (
            <>
              {dir && <span className="dov-dir">{dir}</span>}
              <span className="dov-name">{name}</span>
            </>
          )}
        </span>
        {p.state && !folded && (
          <span className={cx("chip dov-state", p.state.tone)} data-tip={p.state.tip}>
            {p.state.label}
          </span>
        )}
        {!tiny && (
          <span className="dov-pm">
            <span className="pm mono">
              {total.add > 0 && <span className="plus">+{total.add}</span>}
              {total.del > 0 && <span className="minus">-{total.del}</span>}
            </span>
            {sum > 0 && !narrow && (
              <span className="dstat" aria-hidden="true">
                {[0, 1, 2, 3, 4].map((i) => (
                  <i key={i} className={i < nAdd ? "a" : i < nAdd + nDel ? "d" : undefined} />
                ))}
              </span>
            )}
          </span>
        )}
        <span className="flex1" />
        {p.actions && (
          <>
            <span className="dov-acts">{p.actions(compact)}</span>
            {(p.onToggleWs || !noLines) && !compact && <span className="dov-sep" aria-hidden="true" />}
          </>
        )}
        {folded && viewItems.length > 0 && (
          <IconButton tip={t("더 보기")} aria-haspopup="menu" aria-expanded={more.isOpen} active={more.isOpen} onClick={(e) => more.openAt(e.currentTarget, viewItems)}>
            <Ellipsis size={16} />
          </IconButton>
        )}
        {p.onToggleWs && !folded && (
          <IconButton tip={t("공백 무시")} active={p.ignoreWs} aria-pressed={!!p.ignoreWs} onClick={p.onToggleWs}>
            <Space size={15} />
          </IconButton>
        )}
        {mode === "inline" && !noLines && !folded && (
          <IconButton
            tip={wrap ? t("줄 바꿈 끄기") : t("줄 바꿈")}
            active={wrap}
            aria-pressed={wrap}
            onClick={toggleWrap}
          >
            <WrapText size={15} />
          </IconButton>
        )}
        {!noLines && !folded && (
          <div className="seg" role="radiogroup" aria-label={t("보기 방식")}>
            {/* A narrow pane keeps only the icons; the names move to tooltips. */}
            <button
              type="button"
              role="radio"
              aria-checked={mode === "split"}
              aria-label={t("나란히")}
              data-tip={narrow ? t("나란히") : undefined}
              className={cx("seg-b", mode === "split" && "on", narrow && "icon")}
              onClick={() => pick("split")}
            >
              <Columns2 size={13} />
              {!narrow && t("나란히")}
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={mode === "inline"}
              aria-label={t("한 줄로")}
              data-tip={narrow ? t("한 줄로") : undefined}
              className={cx("seg-b", mode === "inline" && "on", narrow && "icon")}
              onClick={() => pick("inline")}
            >
              <Rows2 size={13} />
              {!narrow && t("한 줄로")}
            </button>
          </div>
        )}
        {nav && (
          <>
            {(p.actions || p.onToggleWs || !noLines) && !compact && <span className="dov-sep" aria-hidden="true" />}
            <div className="dov-nav" role="group" aria-label={t("파일 이동")}>
              <IconButton tip={t("이전 파일")} kbd="Alt ↑" disabled={nav.index <= 0} onClick={() => go(-1)}>
                <ChevronUp size={16} />
              </IconButton>
              {!tiny && (
                <span className="dov-count mono" aria-live="polite">
                  {nav.index + 1}/{nav.total}
                </span>
              )}
              <IconButton tip={t("다음 파일")} kbd="Alt ↓" disabled={nav.index >= nav.total - 1} onClick={() => go(1)}>
                <ChevronDown size={16} />
              </IconButton>
            </div>
          </>
        )}
        <IconButton tip={t("닫기")} kbd="Esc" onClick={onClose} className="dov-close">
          <X size={16} />
        </IconButton>
      </div>
      {more.node}
      <DiffBody {...p} wrap={mode === "split" || wrap} mode={mode} twoCols big />
    </div>
  );
}
