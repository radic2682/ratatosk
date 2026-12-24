// The reflog over the graph pane: where HEAD or a branch has been, so that commits lost to a
// reset, a deleted branch or a rebase can be found again.
import { useEffect, useRef, useState } from "react";
import { ChevronDown, Copy, GitBranchPlus, GitMerge, History, RotateCcw } from "lucide-react";
import { call, toRpcError } from "../bridge";
import { keepSelection, moveIndex, reflogKey } from "../core/reflog";
import { absTime, relTime } from "../core/time";
import { t } from "../i18n";
import type { ReflogEntry } from "../protocol";
import { Button, Spinner } from "../ui/primitives";
import { cx } from "../ui/util";
import { Frame } from "./SideView";

const LIMIT = 1000;

/** What a row can do; the writing ones are left out in a read-only view. */
export interface ReflogActions {
  branch?: (sha: string) => void;
  reset?: (el: HTMLElement, sha: string) => void;
  cherryPick?: (sha: string) => void;
  resetDisabled: (sha: string) => boolean;
  cherryPickDisabled: (sha: string) => boolean;
  copy: (sha: string) => void;
  menu: (e: { clientX: number; clientY: number; preventDefault?: () => void }, sha: string) => void;
}

export function ReflogView({
  sessionId,
  reference,
  stamp,
  actions,
  onClose,
  onShow,
  onJump,
}: {
  sessionId: string;
  /** null = HEAD, else a branch. */
  reference: string | null;
  /** Changes whenever refs moved: the list is read again. */
  stamp: string;
  actions: ReflogActions;
  onClose: () => void;
  /** Shows a commit's detail (and brings the graph to it) with the view left open. */
  onShow: (sha: string) => void;
  /** Goes to the commit in the graph, closing the view. */
  onJump: (sha: string) => void;
}) {
  const [entries, setEntries] = useState<ReflogEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [key, setKey] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const shown = useRef<ReflogEntry | null>(null);
  const cur = entries ? keepSelection(entries, key) : null;

  useEffect(() => {
    let alive = true;
    call(sessionId, { type: "reflog", reference, limit: LIMIT }, "reflog")
      .then((r) => {
        if (!alive) return;
        setEntries(r.entries);
        setError(null);
      })
      .catch((e) => alive && setError(toRpcError(e).message));
    return () => {
      alive = false;
    };
  }, [sessionId, reference, stamp]);

  // The first list shows its newest entry's commit; later, a picked lost commit that got a
  // branch is shown again so that the graph goes to it.
  useEffect(() => {
    if (!cur) return;
    const before = shown.current;
    shown.current = cur;
    if (!before || (reflogKey(before) === reflogKey(cur) && !before.reachable && cur.reachable)) onShow(cur.sha);
  }, [cur, onShow]);

  const select = (e: ReflogEntry) => {
    shown.current = e;
    setKey(reflogKey(e));
    onShow(e.sha);
  };

  const onKey = (k: React.KeyboardEvent<HTMLElement>, e: ReflogEntry, i: number) => {
    const to = moveIndex(k.key, i, entries!.length);
    if (to !== null) {
      k.preventDefault();
      const el = listRef.current?.querySelectorAll<HTMLElement>("[role=option]")[to];
      el?.focus();
      select(entries![to]);
    } else if (k.key === "Enter") {
      k.preventDefault();
      if (e.reachable) onJump(e.sha);
      else select(e);
    } else if (k.key === "ContextMenu" || (k.shiftKey && k.key === "F10")) {
      k.preventDefault();
      const r = k.currentTarget.getBoundingClientRect();
      select(e);
      actions.menu({ clientX: r.left + 24, clientY: r.bottom }, e.sha);
    }
  };

  return (
    <Frame icon={<History size={15} />} title="Reflog" sub={reference ?? "HEAD"} ready={!!entries} onClose={onClose}>
      <div className="rl">
        {cur && (
          <div className="rl-bar" role="toolbar" aria-label={t("고른 기록")}>
            <span className="rl-sel mono">{cur.selector}</span>
            <span className="flex1" />
            {actions.branch && (
              <Button aria-label={t("여기서 브랜치 만들기…")} tip={t("여기서 브랜치 만들기…")} onClick={() => actions.branch!(cur.sha)}>
                <GitBranchPlus size={13} />
                <span className="rl-lbl">{t("여기서 브랜치 만들기…")}</span>
              </Button>
            )}
            {actions.reset && (
              <Button aria-label="Reset" tip={t("현재 브랜치를 여기로 Reset")} aria-haspopup="menu" disabled={actions.resetDisabled(cur.sha)} onClick={(e) => actions.reset!(e.currentTarget, cur.sha)}>
                <RotateCcw size={13} />
                <span className="rl-lbl">Reset</span>
                <ChevronDown size={12} />
              </Button>
            )}
            {actions.cherryPick && (
              <Button aria-label="Cherry-pick" tip="Cherry-pick" disabled={actions.cherryPickDisabled(cur.sha)} onClick={() => actions.cherryPick!(cur.sha)}>
                <GitMerge size={13} />
                <span className="rl-lbl">Cherry-pick</span>
              </Button>
            )}
            <Button aria-label={t("SHA 복사")} tip={t("SHA 복사")} onClick={() => actions.copy(cur.sha)}>
              <Copy size={13} />
              <span className="rl-lbl">{t("SHA 복사")}</span>
            </Button>
          </div>
        )}
        <div className="sv-list rl-list" role="listbox" aria-label={t("Reflog 기록")} ref={listRef}>
          {error ? (
            <div className="diff-msg err">{error}</div>
          ) : !entries ? (
            <div className="diff-msg">
              <Spinner /> {t("불러오는 중")}
            </div>
          ) : entries.length === 0 ? (
            <div className="empty-state">
              <b>{t("Reflog 기록이 없습니다")}</b>
              <span className="dim">{t("bare 저장소이거나 Reflog를 끈 저장소에는 남지 않습니다.")}</span>
            </div>
          ) : (
            <>
              {entries.map((e, i) => (
                <div
                  key={e.selector}
                  role="option"
                  tabIndex={cur === e ? 0 : -1}
                  aria-selected={cur === e}
                  className={cx("rl-row", cur === e && "cur", !e.reachable && "lost")}
                  onClick={() => select(e)}
                  onDoubleClick={() => e.reachable && onJump(e.sha)}
                  onContextMenu={(ev) => {
                    select(e);
                    actions.menu(ev, e.sha);
                  }}
                  onKeyDown={(k) => onKey(k, e, i)}
                >
                  <span className="rl-action">
                    <span className="chip">{e.action || t("기타")}</span>
                  </span>
                  <span className="rl-msg">{e.message}</span>
                  {!e.reachable && (
                    <span className="chip rl-lost" data-tip={t("어느 브랜치나 태그에도 없는 커밋입니다. 브랜치를 만들면 그래프에 나타납니다.")}>
                      {t("그래프에 없음")}
                    </span>
                  )}
                  <span className="rl-sha mono">{e.sha.slice(0, 7)}</span>
                  <span className="rl-time" data-tip={absTime(e.date)}>
                    {relTime(e.date)}
                  </span>
                </div>
              ))}
              {entries.length >= LIMIT && <p className="blk-note">{t("최근 {n}개만 보여 줍니다", { n: LIMIT })}</p>}
            </>
          )}
        </div>
      </div>
    </Frame>
  );
}
