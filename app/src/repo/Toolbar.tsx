import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import {
  Archive,
  ArchiveRestore,
  ArrowDownToLine,
  ArrowUpFromLine,
  Check,
  ChevronDown,
  Cloud,
  GitBranch,
  GitBranchPlus,
  Redo2,
  RefreshCw,
  Search,
  Undo2,
  Unlink,
  X,
  SquareTerminal,
} from "lucide-react";
import type { Branch, GraphRow, Refs } from "../protocol";
import { laneVar } from "../core/graph";
import { relTime } from "../core/time";
import { t } from "../i18n";
import { Spinner, useDismiss } from "../ui/primitives";
import { cx } from "../ui/util";

type Op = "fetch" | "pull" | "push";

/** Undo/redo button state: `label` says what it will do; `blocked` why it can't now. */
export interface UndoButton {
  label: string | null;
  blocked: string | null;
  onClick: () => void;
}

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
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { icon: React.ReactNode; label?: string; count?: number; tip: string; kbd?: string; showLabel?: boolean; busy?: boolean }) {
  return (
    <button type="button" className={cx("tb", (!label || !showLabel) && "icon", count ? "has-c" : "", className)} data-tip={tip} data-tip-kbd={kbd} aria-label={tip} {...rest}>
      {busy ? <Spinner size={15} /> : icon}
      {label && showLabel && <span>{label}</span>}
      {count ? <span className="c">{count > 99 ? "99+" : count}</span> : null}
    </button>
  );
}

export function Toolbar({
  width,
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
  onStash,
  onPop,
  termOpen,
  onTerminal,
  undo,
  redo,
  search,
  chip,
}: {
  width: number;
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
  onStash: () => void;
  onPop: () => void;
  /** Built-in terminal (Ctrl+`). */
  termOpen: boolean;
  onTerminal: () => void;
  undo: UndoButton;
  redo: UndoButton;
  search: React.ReactNode;
  /** Warning chip before the search box (early conflict warning). */
  chip?: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const menuRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, menuRef, close);
  useEffect(() => {
    if (open) setFilter("");
  }, [open]);

  const compact = width < 700;
  const detached = !headBranch;
  const busy = busyOp !== null;
  const noBranchTip = t("분리된 HEAD에서는 쓸 수 없습니다");
  const match = (b: Branch) => b.name.toLowerCase().includes(filter.toLowerCase());
  const locals = (refs?.local ?? []).filter(match);
  const remotes = (refs?.remotes ?? []).flatMap((r) => r.branches).filter(match);
  const hasStash = (refs?.stashes.length ?? 0) > 0;

  return (
    <div className="toolbar">
      <div className="pick-wrap" ref={menuRef}>
        <button
          type="button"
          className={cx("pick", detached && "detached")}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          data-tip={detached ? t("HEAD가 브랜치가 아닌 커밋을 가리킵니다") : (headBranch?.length ?? 0) > 22 ? headBranch! : t("브랜치 바꾸기")}
        >
          {detached ? <Unlink size={14} /> : <GitBranch size={14} />}
          <span className="pick-t">{detached ? t("분리된 HEAD · {sha}", { sha: headSha?.slice(0, 7) ?? "" }) : headBranch}</span>
          <ChevronDown size={13} className="cv" />
        </button>
        {open && (
          <div className="menu branch-menu" role="menu">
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

      <div className="grpb">
        <SoftTB
          icon={<Undo2 size={15} />}
          kbd="Ctrl Z"
          unavailable={offline || !!busy || !undo.label || !!undo.blocked}
          tip={!undo.label ? t("되돌릴 작업이 없습니다") : undo.blocked ? t("지금은 되돌릴 수 없습니다: {why}", { why: undo.blocked }) : undo.label}
          onClick={undo.onClick}
        />
        <SoftTB
          icon={<Redo2 size={15} />}
          kbd="Ctrl Shift Z"
          unavailable={offline || !!busy || !redo.label || !!redo.blocked}
          tip={!redo.label ? t("다시 실행할 작업이 없습니다") : redo.blocked ? t("지금은 다시 실행할 수 없습니다: {why}", { why: redo.blocked }) : redo.label}
          onClick={redo.onClick}
        />
      </div>

      <div className="grpb" data-tour="sync">
        <TB icon={<RefreshCw size={15} />} label="Fetch" showLabel={!compact} tip={hasRemote ? t("원격의 새 커밋 받아 오기") : t("원격이 없습니다")} busy={busyOp === "fetch"} disabled={offline || busy || !hasRemote} onClick={() => onOp("fetch")} />
        <button type="button" className="tb split" aria-label={t("Fetch 옵션")} data-tip={t("Fetch 옵션")} aria-haspopup="menu" disabled={offline || busy || !hasRemote} onClick={(e) => onFetchMenu(e.currentTarget)}>
          <ChevronDown size={12} />
        </button>
        <span className="vsep" />
        <TB
          icon={<ArrowDownToLine size={15} />}
          label="Pull"
          showLabel={!compact}
          count={behind}
          tip={detached ? noBranchTip : !hasUpstream ? t("추적 브랜치가 없습니다") : `${behind ? t("받을 커밋 {n}개를 받아 합치기", { n: behind }) : t("받아서 합치기")} · ${pullModeLabel}`}
          busy={busyOp === "pull"}
          disabled={offline || busy || detached || !hasUpstream}
          onClick={() => onOp("pull")}
        />
        <button type="button" className="tb split" aria-label={t("Pull 방식")} data-tip={t("Pull 방식")} aria-haspopup="menu" disabled={offline || busy || detached || !hasUpstream} onClick={(e) => onPullMenu(e.currentTarget)}>
          <ChevronDown size={12} />
        </button>
        <span className="vsep" />
        <TB
          icon={<ArrowUpFromLine size={15} />}
          label="Push"
          showLabel={!compact}
          count={ahead}
          tip={detached ? noBranchTip : !hasRemote ? t("원격이 없습니다") : ahead ? t("올릴 커밋 {n}개 올리기", { n: ahead }) : t("원격에 올리기")}
          busy={busyOp === "push"}
          disabled={offline || busy || detached || !hasRemote}
          onClick={() => onOp("push")}
        />
        <button type="button" className="tb split" aria-label={t("Push 옵션")} data-tip={t("Push 옵션")} aria-haspopup="menu" disabled={offline || busy || detached || !hasRemote} onClick={(e) => onPushMenu(e.currentTarget)}>
          <ChevronDown size={12} />
        </button>
      </div>

      <div className="grpb">
        <TB icon={<GitBranchPlus size={15} />} tip={t("새 브랜치")} disabled={offline || !headSha} onClick={onNewBranch} />
        <TB icon={<Archive size={15} />} tip={canStash ? t("Stash: 작업 중인 변경을 치워 두기") : t("치워 둘 변경이 없습니다")} disabled={offline || !canStash} onClick={onStash} />
        <TB icon={<ArchiveRestore size={15} />} tip={hasStash ? t("Pop: 마지막 Stash 되살리기") : t("Stash가 없습니다")} disabled={offline || !hasStash} onClick={onPop} />
        <TB icon={<SquareTerminal size={15} />} tip={termOpen ? t("터미널 숨기기") : t("터미널")} kbd="Ctrl `" aria-pressed={termOpen} className={termOpen ? "on" : undefined} onClick={onTerminal} />
      </div>

      <span className="flex1" />
      {chip}
      {search}
    </div>
  );
}

// ───────────── search (Ctrl+K) ─────────────

export interface SearchHandle {
  focus: () => void;
}

export const SearchBox = forwardRef<
  SearchHandle,
  {
    compact: boolean;
    search: (q: string) => Promise<number[]>;
    get: (i: number) => GraphRow | undefined;
    ensure: (start: number, end: number) => void;
    version: number;
    /** Graph generation: hits are row indexes, so a rebuilt graph re-runs the search. */
    gen: number;
    onJump: (row: number) => void;
    initialQuery?: string;
  }
>(function SearchBox({ compact, search, get, ensure, version, gen, onJump, initialQuery }, ref) {
  const [q, setQ] = useState(initialQuery ?? "");
  const [open, setOpen] = useState(!!initialQuery);
  const [hits, setHits] = useState<number[] | null>(null);
  const [cur, setCur] = useState(0);
  const [loading, setLoading] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const seq = useRef(0);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, wrapRef, close);

  useImperativeHandle(ref, () => ({
    focus: () => {
      inputRef.current?.focus();
      inputRef.current?.select();
      setOpen(true);
    },
  }));

  useEffect(() => {
    const term = q.trim();
    if (!term) {
      setHits(null);
      return;
    }
    const s = ++seq.current;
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
  }, [q, gen]); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = (i: number) => {
    const row = hits?.[i];
    if (row === undefined) return;
    onJump(row);
    setOpen(false);
    inputRef.current?.blur();
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown") setCur((c) => Math.min((hits?.length ?? 1) - 1, c + 1));
    else if (e.key === "ArrowUp") setCur((c) => Math.max(0, c - 1));
    else if (e.key === "Enter") pick(cur);
    else if (e.key === "Escape") {
      setOpen(false);
      inputRef.current?.blur();
    } else return;
    e.preventDefault();
  };

  void version; // re-render when pages arrive
  const shown = (hits ?? []).slice(0, 30);
  return (
    <div className={cx("search-wrap", compact && "compact")} ref={wrapRef}>
      <div className="search" onClick={() => inputRef.current?.focus()}>
        <Search size={14} />
        <input
          ref={inputRef}
          value={q}
          placeholder={t("검색")}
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
          !compact && <kbd>Ctrl K</kbd>
        )}
      </div>
      {open && q.trim() && (
        <div className="menu search-menu" role="listbox">
          {loading && hits === null ? (
            <div className="menu-empty">
              <Spinner /> {t("찾는 중")}
            </div>
          ) : shown.length === 0 ? (
            <div className="menu-empty">{t("맞는 커밋이 없습니다")}</div>
          ) : (
            <>
              <div className="menu-h">
                {t("메시지 · 작성자 · SHA")} <span className="menu-h-n">{hits!.length >= 50 ? t("50개 넘음") : t("{n}개", { n: hits!.length })}</span>
              </div>
              <div className="menu-scroll">
                {shown.map((r, i) => {
                  const row = get(r);
                  return (
                    <button key={r} type="button" role="option" aria-selected={i === cur} className={cx("hit", i === cur && "on")} onMouseEnter={() => setCur(i)} onClick={() => pick(i)}>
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
