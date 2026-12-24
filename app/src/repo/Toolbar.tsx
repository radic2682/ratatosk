import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  ChevronDown,
  Ellipsis,
  Cloud,
  GitBranch,
  GitBranchPlus,
  Redo2,
  RefreshCw,
  Search,
  Undo2,
  ArrowRightLeft,
  Unlink,
  X,
  SquareTerminal,
} from "lucide-react";
import type { Branch, GraphRow, Refs } from "../protocol";
import { laneVar } from "../core/graph";
import { splitTail } from "../core/text";
import { relTime } from "../core/time";
import { t } from "../i18n";
import { useMenu, type MenuItem } from "../ui/Menu";
import { IconButton, Spinner, useDismiss } from "../ui/primitives";
import { cx } from "../ui/util";
import { undoReason } from "../core/undoReason";
import { CodeSearchPane, ScopeSwitch, useCodeSearch, type CodeSearchApi, type SearchScope } from "./CodeSearch";

type Op = "fetch" | "pull" | "push";

/** Undo/redo button state: `label` says what it will do; `blocked` why it can't now. */
export interface UndoButton {
  label: string | null;
  blocked: string | null;
  onClick: () => void;
}

/** Ahead/behind and button counts stay short. */
const capped = (n: number) => (n > 99 ? "99+" : String(n));

/** Icon button that stays hoverable when unavailable, so its tooltip can say why. */
function SoftTB({ icon, tip, kbd, unavailable, onClick }: { icon: React.ReactNode; tip: string; kbd?: string; unavailable: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      className="tb icon"
      data-tip={tip}
      data-tip-kbd={unavailable ? undefined : kbd}
      aria-label={tip}
      aria-disabled={unavailable || undefined}
      onClick={() => !unavailable && onClick()}
    >
      {icon}
    </button>
  );
}

function TB({
  icon,
  label,
  count,
  tip,
  kbd,
  showLabel = true,
  busy,
  className,
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  icon: React.ReactNode;
  label?: string;
  count?: number;
  tip: string;
  kbd?: string;
  showLabel?: boolean;
  busy?: boolean;
}) {
  const text = label && showLabel ? label : null;
  const n = count ? <b>{capped(count)}</b> : null;
  return (
    <button type="button" className={cx("tb", !text && !n && "icon", className)} data-tip={tip} data-tip-kbd={kbd} aria-label={tip} {...rest}>
      {busy ? <Spinner size={15} /> : icon}
      {text ? (
        <span>
          {text}
          {n && <> {n}</>}
        </span>
      ) : (
        n
      )}
    </button>
  );
}

/**
 * How much of the toolbar to keep, from everything (0) to the least (7). Each step drops the
 * least needed part: 1 the search box gets shorter, 2 Pull / Push / Stash lose their labels
 * (counts stay) and the picker its ahead/behind, 3 Stash and terminal go into the ⋯ menu,
 * 4 the search box shrinks to an icon, 5 undo and redo go into the menu, 6 the branch picker
 * shows only its icon, 7 Fetch / Pull / Push go into the menu too and the conflict chip is left
 * out (only a very narrow pane, e.g. 150 % zoom in a small
 * window, gets this far). Until 6 the picker keeps room for the end of the branch name.
 * Starts from 0 whenever the width changes and steps up until the content fits, before paint.
 */
const MAX_TIER = 7;

function backBranch(local: Branch[], headSha: string | null, prev: string | null): Branch | undefined {
  const pick = (list: Branch[]) => [prev, "main", "master"].map((n) => list.find((b) => b.name === n)).find(Boolean);
  const here = local.filter((b) => b.sha === headSha);
  return pick(here) ?? here[0] ?? pick(local);
}

export type SearchSize = "full" | "compact" | "icon";

export function Toolbar({
  refs,
  headBranch,
  headSha,
  ahead,
  behind,
  busyOp,
  offline,
  canStash,
  hasRemote,
  hasUpstream,
  onOp,
  onPullMenu,
  onPushMenu,
  onFetchMenu,
  pullModeLabel,
  onCheckout,
  onNewBranch,
  prevBranch = null,
  bare = false,
  onStash,
  onPop,
  termOpen,
  onTerminal,
  undo,
  redo,
  search,
  chip,
  readOnly = false,
}: {
  refs: Refs | null;
  headBranch: string | null;
  headSha: string | null;
  ahead: number;
  behind: number;
  busyOp: Op | null;
  offline: boolean;
  canStash: boolean;
  hasRemote: boolean;
  hasUpstream: boolean;
  onOp: (op: Op) => void;
  /** Opens the Pull options / Fetch options menu under the chevron. */
  onPullMenu: (el: HTMLElement) => void;
  onPushMenu: (el: HTMLElement) => void;
  onFetchMenu: (el: HTMLElement) => void;
  pullModeLabel: string;
  onCheckout: (branch: string, remote: boolean) => void;
  onNewBranch: () => void;
  /** The branch HEAD was on before it was detached, if known. */
  prevBranch?: string | null;
  /** A bare repository cannot switch branches. */
  bare?: boolean;
  onStash: () => void;
  onPop: () => void;
  /** Built-in terminal (Ctrl+`). */
  termOpen: boolean;
  onTerminal: () => void;
  undo: UndoButton;
  redo: UndoButton;
  /** The search box: `icon` asks for the one-button form when there is no room; `onWide` reports it is in use. */
  search: (size: SearchSize, onWide: (wide: boolean) => void) => React.ReactNode;
  /** Warning chip before the search box (early conflict warning). */
  chip?: React.ReactNode;
  /** A read-only view: only the branch picker (it jumps to a branch), Fetch and search remain. */
  readOnly?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const menuRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, menuRef, close);
  useEffect(() => {
    if (open) setFilter("");
  }, [open]);

  const rootRef = useRef<HTMLDivElement>(null);
  const [tier, setTier] = useState(0);
  const [boxW, setBoxW] = useState(0);
  // A search box in use takes more room.
  const [searching, setSearching] = useState(false);
  const moreMenu = useMenu();
  const stashMenu = useMenu();
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setBoxW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // New width, branch name or counts: try the full toolbar again.
  useLayoutEffect(() => setTier(0), [boxW, headBranch, ahead, behind, searching]);
  // Still too wide: take the next step.
  useLayoutEffect(() => {
    const el = rootRef.current;
    if (el && tier < MAX_TIER && el.scrollWidth > el.clientWidth) setTier(tier + 1);
  });
  const compact = tier >= 2;
  const folded = tier >= 3;
  const foldUndo = tier >= 5;
  const pickIcon = tier >= 6 && !!headBranch; // detached keeps its sha
  const foldSync = tier >= 7 && !readOnly;
  const detached = !headBranch;
  // The end of the name (or the commit) says the most: the start gives way first.
  const shortSha = headSha?.slice(0, 7) ?? "";
  const pickText = detached ? t("분리된 HEAD · {sha}", { sha: shortSha }) : headBranch;
  // Detached: the commit, with a badge saying why there is no name. Button labels go before the badge.
  const [pickHead, pickTail] = detached ? ["", shortSha] : splitTail(pickText);
  const badge = detached && tier < 4;
  const busy = busyOp !== null;
  const showSync = !detached && !compact && !pickIcon;
  const abUp = showSync && ahead > 0 ? `↑${capped(ahead)}` : "";
  const abDown = showSync && behind > 0 ? `↓${capped(behind)}` : "";
  const noBranchTip = t("분리된 HEAD에서는 쓸 수 없습니다");
  const match = (b: Branch) => b.name.toLowerCase().includes(filter.toLowerCase());
  const locals = (refs?.local ?? []).filter(match);
  const remotes = (refs?.remotes ?? []).flatMap((r) => r.branches).filter(match);
  const hasStash = (refs?.stashes.length ?? 0) > 0;
  // Where to go back to from a detached HEAD: a branch at this very commit, else the one HEAD
  // was on, else the default branch.
  const wayBack = detached && !bare ? backBranch(refs?.local ?? [], headSha, prevBranch) : undefined;

  const undoTip = !undo.label ? t("되돌릴 작업이 없습니다") : undo.blocked ? t("지금은 되돌릴 수 없습니다: {why}", { why: undoReason(undo.blocked) }) : undo.label;
  const redoTip = !redo.label ? t("다시 실행할 작업이 없습니다") : redo.blocked ? t("지금은 다시 실행할 수 없습니다: {why}", { why: undoReason(redo.blocked) }) : redo.label;
  const fetchTip = hasRemote ? t("원격의 새 커밋 받아 오기") : t("원격이 없습니다");
  const pullTip = detached ? noBranchTip : !hasUpstream ? t("추적 브랜치가 없습니다") : `${behind ? t("받을 커밋 {n}개를 받아 합치기", { n: behind }) : t("받아서 합치기")} · ${pullModeLabel}`;
  const pushTip = detached ? noBranchTip : !hasRemote ? t("원격이 없습니다") : ahead ? t("올릴 커밋 {n}개 올리기", { n: ahead }) : t("원격에 올리기");
  // Stash and Pop: the Stash button's menu, and part of the ⋯ menu when that button is folded.
  const stashItems: MenuItem[] = [
    {
      label: t("Stash"),
      icon: <Archive size={14} />,
      disabled: offline || !canStash,
      tip: canStash ? t("Stash: 작업 중인 변경을 치워 두기") : t("치워 둘 변경이 없습니다"),
      onSelect: onStash,
    },
    {
      label: t("Pop"),
      icon: <ArchiveRestore size={14} />,
      disabled: offline || !hasStash,
      tip: hasStash ? t("Pop: 마지막 Stash 되살리기") : t("Stash가 없습니다"),
      onSelect: onPop,
    },
  ];
  // What the ⋯ button holds when the toolbar is narrow: the parts that did not fit, in toolbar order.
  const moreItems: MenuItem[] = [
    ...(foldUndo
      ? ([
          {
            label: undoTip,
            icon: <Undo2 size={14} />,
            kbd: "Ctrl Z",
            disabled: offline || !!busy || !undo.label || !!undo.blocked,
            onSelect: undo.onClick,
          },
          {
            label: redoTip,
            icon: <Redo2 size={14} />,
            kbd: "Ctrl Shift Z",
            disabled: offline || !!busy || !redo.label || !!redo.blocked,
            onSelect: redo.onClick,
          },
          { kind: "sep" },
        ] as MenuItem[])
      : []),
    ...(foldSync
      ? ([
          {
            label: "Fetch",
            icon: <RefreshCw size={14} />,
            tip: fetchTip,
            disabled: offline || busy || !hasRemote,
            onSelect: () => onOp("fetch"),
          },
          {
            label: "Pull",
            icon: <ArrowDownToLine size={14} />,
            tip: pullTip,
            disabled: offline || busy || detached || !hasUpstream,
            onSelect: () => onOp("pull"),
          },
          {
            label: "Push",
            icon: <ArrowUpFromLine size={14} />,
            tip: pushTip,
            disabled: offline || busy || detached || !hasRemote,
            onSelect: () => onOp("push"),
          },
          { kind: "sep" },
        ] as MenuItem[])
      : []),
    {
      label: t("새 브랜치"),
      icon: <GitBranchPlus size={14} />,
      disabled: offline || !headSha,
      onSelect: onNewBranch,
    },
    ...stashItems,
    { kind: "sep" },
    {
      label: t("터미널"),
      icon: <SquareTerminal size={14} />,
      kbd: "Ctrl `",
      checked: termOpen,
      onSelect: onTerminal,
    },
  ];

  return (
    <div className="toolbar" ref={rootRef}>
      <div className={cx("pick-wrap", detached && "detached", pickIcon && "narrow")} style={{ ["--tail" as string]: `${pickTail.length + (pickHead ? 2 : 0)}`, ["--ab" as string]: `${abUp.length + abDown.length}` }} ref={menuRef}>
        <button
          type="button"
          className={cx("pick", detached && "detached")}
          aria-label={pickIcon || detached ? pickText : undefined}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          data-tip={
            detached
              ? !badge || pickIcon
                ? `${pickText} · ${t("HEAD가 브랜치가 아닌 커밋을 가리킵니다")}`
                : t("HEAD가 브랜치가 아닌 커밋을 가리킵니다")
              : pickIcon || pickHead
                ? headBranch
                : readOnly
                  ? t("브랜치로 이동")
                  : t("브랜치 바꾸기")
          }
        >
          {detached ? <Unlink size={14} /> : <GitBranch size={14} />}
          <span className="pick-t">
            {pickHead && <span className="pick-h">{pickHead}</span>}
            <span className="pick-e">{pickTail}</span>
          </span>
          {(abUp || abDown) && (
            <span className="pick-ab">
              {abUp && <span className="up">{abUp}</span>}
              {abDown && <span className="down">{abDown}</span>}
            </span>
          )}
          {badge && !pickIcon && <span className="pick-badge">{t("분리된 HEAD")}</span>}
          <ChevronDown size={13} className="cv" />
        </button>
        {open && (
          <div className="menu branch-menu" role="menu">
            {detached && !readOnly && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="menu-i"
                  disabled={offline || !headSha}
                  onClick={() => {
                    setOpen(false);
                    onNewBranch();
                  }}
                >
                  <GitBranchPlus size={13} className="menu-ic" />
                  <span className="menu-t">{t("여기서 새 브랜치 만들기")}</span>
                </button>
                {wayBack && (
                  <button
                    type="button"
                    role="menuitem"
                    className="menu-i"
                    disabled={offline}
                    onClick={() => {
                      setOpen(false);
                      onCheckout(wayBack.name, false);
                    }}
                  >
                    <ArrowRightLeft size={13} className="menu-ic" />
                    <span className="menu-t">{t("{name:으로} 전환", { name: wayBack.name })}</span>
                  </button>
                )}
                <div className="menu-sep" role="separator" />
              </>
            )}
            <input
              className="input sm"
              placeholder={t("브랜치 찾기")}
              value={filter}
              autoFocus
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && locals[0]) {
                  setOpen(false);
                  if (!locals[0].isHead) onCheckout(locals[0].name, false);
                }
              }}
            />
            <div className="menu-scroll">
              <div className="menu-h">{t("로컬")}</div>
              {locals.length === 0 && <div className="menu-empty">{t("없음")}</div>}
              {locals.map((b) => (
                <button
                  key={b.name}
                  type="button"
                  role="menuitem"
                  className={cx("menu-i", b.isHead && "on")}
                  onClick={() => {
                    setOpen(false);
                    if (!b.isHead) onCheckout(b.name, false);
                  }}
                >
                  <span className="dotc" style={{ background: laneVar(b.color) }} />
                  <span className="menu-t">{b.name}</span>
                  {b.isHead && <Check size={13} className="menu-check" />}
                </button>
              ))}
              {remotes.length > 0 && <div className="menu-h">{t("원격")}</div>}
              {remotes.map((b) => (
                <button
                  key={b.name}
                  type="button"
                  role="menuitem"
                  className="menu-i"
                  onClick={() => {
                    setOpen(false);
                    onCheckout(b.name, true);
                  }}
                >
                  <Cloud size={12} className="menu-ic" />
                  <span className="menu-t">{b.name}</span>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {!foldSync && (
        <>
          <span className="vsep" />
          <div className="tb-set tb-sync" data-tour="sync">
            <div className="tb-group">
              <TB icon={<RefreshCw size={15} />} tip={fetchTip} busy={busyOp === "fetch"} disabled={offline || busy || !hasRemote} onClick={() => onOp("fetch")} />
              {!readOnly && (
                <button
                  type="button"
                  className="tb split"
                  aria-label={t("Fetch 옵션")}
                  data-tip={t("Fetch 옵션")}
                  aria-haspopup="menu"
                  disabled={offline || busy || !hasRemote}
                  onClick={(e) => onFetchMenu(e.currentTarget)}
                >
                  <ChevronDown size={12} />
                </button>
              )}
            </div>
            {!readOnly && (
              <>
                {/* Filled only when there is something to take or to send. */}
                <div className={cx("tb-group", behind > 0 && "primary")}>
                  <TB
                    icon={<ArrowDownToLine size={15} />}
                    label="Pull"
                    showLabel={!compact}
                    count={behind}
                    tip={pullTip}
                    busy={busyOp === "pull"}
                    disabled={offline || busy || detached || !hasUpstream}
                    onClick={() => onOp("pull")}
                  />
                  <button
                    type="button"
                    className="tb split"
                    aria-label={t("Pull 방식")}
                    data-tip={t("Pull 방식")}
                    aria-haspopup="menu"
                    disabled={offline || busy || detached || !hasUpstream}
                    onClick={(e) => onPullMenu(e.currentTarget)}
                  >
                    <ChevronDown size={12} />
                  </button>
                </div>
                <div className={cx("tb-group", ahead > 0 && "primary")}>
                  <TB
                    icon={<ArrowUpFromLine size={15} />}
                    label="Push"
                    showLabel={!compact}
                    count={ahead}
                    tip={pushTip}
                    busy={busyOp === "push"}
                    disabled={offline || busy || detached || !hasRemote}
                    onClick={() => onOp("push")}
                  />
                  <button
                    type="button"
                    className="tb split"
                    aria-label={t("Push 옵션")}
                    data-tip={t("Push 옵션")}
                    aria-haspopup="menu"
                    disabled={offline || busy || detached || !hasRemote}
                    onClick={(e) => onPushMenu(e.currentTarget)}
                  >
                    <ChevronDown size={12} />
                  </button>
                </div>
              </>
            )}
          </div>
        </>
      )}

      <span className="flex1" />
      {!foldSync && chip}
      {search(tier >= 4 ? "icon" : tier >= 1 ? "compact" : "full", setSearching)}
      {!foldUndo && !readOnly && (
        <div className="tb-set">
          <SoftTB icon={<Undo2 size={15} />} kbd="Ctrl Z" unavailable={offline || !!busy || !undo.label || !!undo.blocked} tip={undoTip} onClick={undo.onClick} />
          <SoftTB icon={<Redo2 size={15} />} kbd="Ctrl Shift Z" unavailable={offline || !!busy || !redo.label || !!redo.blocked} tip={redoTip} onClick={redo.onClick} />
        </div>
      )}
      {!readOnly && (
        <>
          {!foldUndo && <span className="vsep" />}
          <div className="tb-set">
            {folded ? (
              <IconButton tip={t("더 보기")} aria-haspopup="menu" aria-expanded={moreMenu.isOpen} active={moreMenu.isOpen} onClick={(e) => moreMenu.openAt(e.currentTarget, moreItems)}>
                <Ellipsis size={15} />
              </IconButton>
            ) : (
              <>
                <button
                  type="button"
                  className={cx("tb", compact && "icon")}
                  aria-label={t("Stash")}
                  data-tip={compact ? t("Stash") : undefined}
                  aria-haspopup="menu"
                  aria-expanded={stashMenu.isOpen}
                  disabled={offline}
                  onClick={(e) => stashMenu.openAt(e.currentTarget, stashItems)}
                >
                  <Archive size={15} />
                  {!compact && (
                    <>
                      <span>{t("Stash")}</span>
                      <ChevronDown size={12} className="cv" />
                    </>
                  )}
                </button>
                <TB icon={<SquareTerminal size={15} />} tip={termOpen ? t("터미널 숨기기") : t("터미널")} kbd="Ctrl `" aria-pressed={termOpen} className={termOpen ? "on" : undefined} onClick={onTerminal} />
              </>
            )}
          </div>
        </>
      )}
      {stashMenu.node}
      {moreMenu.node}
    </div>
  );
}

// ───────────── search (Ctrl+K) ─────────────

export interface SearchHandle {
  /** `scope`: open in that scope (else the last one used). */
  focus: (scope?: SearchScope) => void;
}

export const SearchBox = forwardRef<
  SearchHandle,
  {
    compact: boolean;
    /** No room for the field: show a search button that opens it over the toolbar. */
    iconOnly?: boolean;
    search: (q: string) => Promise<number[]>;
    get: (i: number) => GraphRow | undefined;
    ensure: (start: number, end: number) => void;
    version: number;
    /** Graph generation: hits are row indexes, so a rebuilt graph re-runs the search. */
    gen: number;
    onJump: (row: number) => void;
    /** The box is in use (focus or text in it), so it is wider. */
    onWide?: (wide: boolean) => void;
    initialQuery?: string;
    /** The code scope; absent = only message/author/SHA. */
    code?: CodeSearchApi;
    initialScope?: SearchScope;
    /** Which repository this is: code results of another one are dropped. */
    repo?: string;
  }
>(function SearchBox({ compact, iconOnly, search, get, ensure, version, gen, onJump, onWide, initialQuery, code: codeApi, initialScope, repo = "" }, ref) {
  const [q, setQ] = useState(initialQuery ?? "");
  const [open, setOpen] = useState(!!initialQuery);
  const [hits, setHits] = useState<number[] | null>(null);
  const [cur, setCur] = useState(0);
  const [loading, setLoading] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const seq = useRef(0);
  // Icon form: the field exists only while expanded.
  const [expanded, setExpanded] = useState(!!initialQuery);
  const shut = iconOnly && !expanded;
  const close = useCallback(() => {
    setOpen(false);
    setExpanded(false);
  }, []);
  useDismiss(open, wrapRef, close);
  const [focused, setFocused] = useState(false);
  const blurTimer = useRef(0);
  useEffect(() => () => clearTimeout(blurTimer.current), []);
  const wide = focused || q !== "";
  useLayoutEffect(() => onWide?.(wide), [wide]); // eslint-disable-line react-hooks/exhaustive-deps
  const code = useCodeSearch(codeApi, q, open, repo, initialScope);
  const inCode = code.scope === "code";
  const wantFocus = useRef(false);
  useEffect(() => {
    if (!shut && wantFocus.current) {
      wantFocus.current = false;
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  });

  useImperativeHandle(ref, () => ({
    focus: (scope) => {
      if (scope && code.available) code.setScope(scope);
      wantFocus.current = true;
      setExpanded(true);
      setOpen(true);
      inputRef.current?.focus();
      inputRef.current?.select();
    },
  }));

  useEffect(() => {
    const term = inCode ? "" : q.trim();
    if (!term) {
      setHits(null);
      return;
    }
    const s = ++seq.current;
    // Hits of the previous text or graph version would jump to the wrong rows.
    setHits(null);
    setCur(0);
    setLoading(true);
    const t = window.setTimeout(async () => {
      const rows = await search(term);
      if (s !== seq.current) return;
      setHits(rows);
      setCur(0);
      setLoading(false);
      for (const r of rows.slice(0, 30)) ensure(r, r + 1);
    }, 160);
    return () => clearTimeout(t);
  }, [q, gen, inCode]); // eslint-disable-line react-hooks/exhaustive-deps

  // The demo preset shows results right away.
  const autoRun = useRef(initialScope === "code" && !!initialQuery);
  useEffect(() => {
    if (!autoRun.current || !inCode) return;
    const timer = window.setTimeout(() => {
      autoRun.current = false;
      void code.run();
    }, 0);
    return () => clearTimeout(timer);
  });

  const pick = (i: number) => {
    const row = hits?.[i];
    if (row === undefined) return;
    onJump(row);
    close();
    inputRef.current?.blur();
  };

  const pickCode = (i: number) => {
    if (!code.pick(i)) return;
    close();
    inputRef.current?.blur();
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown") inCode ? code.move(1) : setCur((c) => Math.min((hits?.length ?? 1) - 1, c + 1));
    else if (e.key === "ArrowUp") inCode ? code.move(-1) : setCur((c) => Math.max(0, c - 1));
    else if (e.key === "Enter") {
      if (!inCode) pick(cur);
      else if (code.hits.length) pickCode(code.cur);
      else void code.run();
    }
    else if (e.key === "Escape") {
      close();
      inputRef.current?.blur();
    } else return;
    e.preventDefault();
  };

  void version; // re-render when pages arrive
  const shown = (hits ?? []).slice(0, 30);
  if (shut) {
    return (
      <div className="search-wrap icon" ref={wrapRef}>
        <IconButton
          tip={t("커밋 검색")}
          kbd="Ctrl K"
          active={!!q.trim()}
          onClick={() => {
            wantFocus.current = true;
            setExpanded(true);
            setOpen(true);
          }}
        >
          <Search size={15} />
        </IconButton>
      </div>
    );
  }
  return (
    <div
      className={cx("search-wrap", compact && "compact", iconOnly && "icon", wide && "wide")}
      ref={wrapRef}
      // Focus moving between the field and the menu keeps the box as it is.
      onFocus={() => {
        clearTimeout(blurTimer.current);
        setFocused(true);
        // The wider box may push the toolbar down to its icon form: the field stays then.
        setExpanded(true);
      }}
      onBlur={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        // The toolbar moves back only after the click that took the focus has landed.
        blurTimer.current = window.setTimeout(() => {
          setFocused(false);
          if (!iconOnly) setExpanded(false);
        }, 200);
      }}
    >
      <div className="search" onClick={() => inputRef.current?.focus()}>
        <Search size={14} />
        <input
          ref={inputRef}
          value={q}
          placeholder={inCode ? t("코드 검색") : t("검색")}
          aria-label={t("커밋 검색")}
          onChange={(e) => {
            setQ(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKey}
          spellCheck={false}
        />
        {q ? (
          <button type="button" className="search-x" aria-label={t("지우기")} onClick={() => (setQ(""), inputRef.current?.focus())}>
            <X size={13} />
          </button>
        ) : (
          (wide || !compact) && <kbd>Ctrl K</kbd>
        )}
      </div>
      {open && (code.available || q.trim()) && (
        <div
          className="menu search-menu"
          // Clicks on the switches keep the focus (and the typing) in the search field.
          onMouseDown={(e) => !(e.target instanceof HTMLInputElement && e.target.type === "text") && e.preventDefault()}
          onKeyDown={(e) => {
            if (e.key !== "Escape" || e.nativeEvent.isComposing) return;
            e.preventDefault();
            e.stopPropagation();
            close();
            inputRef.current?.blur();
          }}
        >
          {code.available && <ScopeSwitch code={code} />}
          {inCode ? (
            <CodeSearchPane code={code} q={q} onKey={onKey} onPick={pickCode} />
          ) : !q.trim() ? null : loading && hits === null ? (
            <div className="menu-empty">
              <Spinner /> {t("찾는 중")}
            </div>
          ) : shown.length === 0 ? (
            <div className="menu-empty">{t("맞는 커밋이 없습니다")}</div>
          ) : (
            <>
              <div className="menu-h">
                {t("결과")} <span className="menu-h-n">{hits!.length >= 50 ? t("50개 넘음") : t("{n}개", { n: hits!.length })}</span>
              </div>
              <div className="menu-scroll" role="listbox" aria-label={t("결과")}>
                {shown.map((r, i) => {
                  const row = get(r);
                  return (
                    <button
                      key={r}
                      type="button"
                      role="option"
                      aria-selected={i === cur}
                      className={cx("hit", i === cur && "on")}
                      onMouseEnter={() => setCur(i)}
                      onClick={() => pick(i)}
                      aria-label={row ? undefined : t("불러오는 중")}
                      aria-busy={row ? undefined : true}
                    >
                      {row ? (
                        <>
                          <span className="hit-msg">{row.summary}</span>
                          <span className="hit-meta">
                            {row.author} · {relTime(row.time)} · <span className="mono">{row.short}</span>
                          </span>
                        </>
                      ) : (
                        <span className="sk" style={{ width: 180 }} />
                      )}
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
});
