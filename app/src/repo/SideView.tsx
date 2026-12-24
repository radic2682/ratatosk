// Views that take over the graph pane: file history, blame, and compare.
import { Avatar } from "../ui/Avatar";
import { useEffect, useRef, useState } from "react";
import { ArrowRight, FileClock, GitCompare, History, X } from "lucide-react";
import { call, toRpcError } from "../bridge";
import { languageFor } from "../core/highlight";
import { absTime, relTime } from "../core/time";
import { t } from "../i18n";
import type { BlameLine, FileChange, FileDiff, HistoryEntry } from "../protocol";
import { IconButton, Spinner } from "../ui/primitives";
import { highlightLine, useSyntaxReady } from "../ui/syntax";
import { cx } from "../ui/util";
import { hasOpenOverlay } from "../ui/overlays";
import { DiffView } from "./DiffView";
import { FileRow } from "./FileRow";

export type Side =
  | { kind: "history"; path: string }
  | { kind: "blame"; path: string; rev: string | null }
  | { kind: "compare"; from: string; to: string | null; fromLabel: string; toLabel: string }
  | { kind: "reflog"; reference: string | null };

function useEsc(onClose: () => void, ref: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      // A background tab keeps its side view mounted but hidden: only the shown one answers.
      const el = ref.current;
      if (!el || el.closest("[hidden]")) return;
      if (e.key === "Escape" && !e.isComposing && !e.defaultPrevented && !hasOpenOverlay(".scrim, .diff-overlay, .ctx-menu")) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose, ref]);
}

export function Frame({ icon, title, sub, ready, onClose, children }: { icon: React.ReactNode; title: string; sub: string; ready: boolean; onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEsc(onClose, ref);
  // Focus starts in the content: the picked row of the list, or the scroller. Until that is there
  // the view itself holds it.
  useEffect(() => {
    const root = ref.current;
    const at = document.activeElement;
    if (!root || (ready && at !== root && at !== document.body)) return;
    (root.querySelector<HTMLElement>(".sv-list [aria-selected=true], .blame") ?? root).focus({ preventScroll: true });
  }, [ready]);
  return (
    <div className="sideview" role="region" aria-label={title} tabIndex={-1} ref={ref}>
      <div className="dov-head">
        <span className="dov-ic">{icon}</span>
        <b className="sv-title">{title}</b>
        <span className="sv-sub selectable" data-tip={sub}>
          {sub}
        </span>
        <span className="flex1" />
        <IconButton tip={t("닫기")} kbd="Esc" onClick={onClose} className="sv-close">
          <X size={16} />
        </IconButton>
      </div>
      <div className="sv-body">{children}</div>
    </div>
  );
}

function useDiff(sessionId: string, req: { target: { type: "commit"; sha: string } | { type: "range"; from: string; to: string | null }; path: string } | null) {
  const [state, setState] = useState<{ diff: FileDiff | null; loading: boolean; error: string | null }>({ diff: null, loading: false, error: null });
  const key = req ? JSON.stringify(req) : "";
  useEffect(() => {
    if (!req) return setState({ diff: null, loading: false, error: null });
    let alive = true;
    setState({ diff: null, loading: true, error: null });
    call(sessionId, { type: "diff", target: req.target, path: req.path }, "diff")
      .then((r) => alive && setState({ diff: r.diff, loading: false, error: null }))
      .catch((e) => alive && setState({ diff: null, loading: false, error: toRpcError(e).message }));
    return () => {
      alive = false;
    };
  }, [sessionId, key]); // eslint-disable-line react-hooks/exhaustive-deps
  return state;
}

export function HistoryView({ sessionId, path, onClose, onJump }: { sessionId: string; path: string; onClose: () => void; onJump: (sha: string) => void }) {
  const [entries, setEntries] = useState<HistoryEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cur, setCur] = useState<HistoryEntry | null>(null);
  useEffect(() => {
    let alive = true;
    call(sessionId, { type: "fileHistory", path, limit: 500 }, "history")
      .then((r) => {
        if (!alive) return;
        setEntries(r.entries);
        setCur(r.entries[0] ?? null);
      })
      .catch((e) => alive && setError(toRpcError(e).message));
    return () => {
      alive = false;
    };
  }, [sessionId, path]);
  const d = useDiff(sessionId, cur ? { target: { type: "commit", sha: cur.sha }, path: cur.path } : null);
  return (
    <Frame icon={<History size={15} />} title={t("파일 기록")} sub={path} ready={!!entries} onClose={onClose}>
      <div className="sv-list" role="listbox" aria-label={t("커밋")}>
        {error ? (
          <div className="diff-msg err">{error}</div>
        ) : !entries ? (
          <div className="diff-msg">
            <Spinner /> {t("불러오는 중")}
          </div>
        ) : entries.length === 0 ? (
          <div className="empty-state">
            <b>{t("이 파일을 바꾼 커밋이 없습니다")}</b>
          </div>
        ) : (
          entries.map((e) => (
            <div
              key={e.sha}
              role="option"
              tabIndex={0}
              aria-selected={cur?.sha === e.sha}
              className={cx("hist", cur?.sha === e.sha && "cur")}
              onClick={() => setCur(e)}
              onDoubleClick={() => onJump(e.sha)}
              onKeyDown={(k) => {
                if (k.key === "Enter") onJump(e.sha);
                else if (k.key === "ArrowDown" || k.key === "ArrowUp") {
                  k.preventDefault();
                  const sib = (k.key === "ArrowDown" ? k.currentTarget.nextElementSibling : k.currentTarget.previousElementSibling) as HTMLElement | null;
                  sib?.focus();
                  sib?.click();
                }
              }}
            >
              <span className="hist-msg">{e.summary}</span>
              <span className="hist-meta">
                <Avatar name={e.author} size="xs" />
                {e.author} · <span data-tip={absTime(e.time)}>{relTime(e.time)}</span> · <span className="mono">{e.short}</span>
                {e.path !== path && <span className="chip">{e.path}</span>}
              </span>
            </div>
          ))
        )}
      </div>
      <div className="sv-diff">
        {cur && (
          <>
            <div className="sv-diff-h">
              <span className="ellipsis">{cur.summary}</span>
              <button type="button" className="link-btn" onClick={() => onJump(cur.sha)}>
                {t("그래프에서 보기")}
                <ArrowRight size={12} />
              </button>
            </div>
            <DiffView diff={d.diff} loading={d.loading} error={d.error} path={cur.path} side={null} busy={false} sessionId={sessionId} revs={{ before: `${cur.sha}^`, after: cur.sha }} />
          </>
        )}
      </div>
    </Frame>
  );
}

export function BlameView({ sessionId, path, rev, onClose, onJump }: { sessionId: string; path: string; rev: string | null; onClose: () => void; onJump: (sha: string) => void }) {
  const [lines, setLines] = useState<BlameLine[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lang = languageFor(path);
  const ready = useSyntaxReady(lang);
  useEffect(() => {
    let alive = true;
    call(sessionId, { type: "blame", path, rev }, "blame")
      .then((r) => {
        if (!alive) return;
        setLines(r.lines);
        setTruncated(r.truncated);
      })
      .catch((e) => alive && setError(toRpcError(e).message));
    return () => {
      alive = false;
    };
  }, [sessionId, path, rev]);
  return (
    <Frame icon={<FileClock size={15} />} title={t("줄별 작성자")} sub={rev ? `${path} @ ${rev.slice(0, 7)}` : path} ready={!!lines} onClose={onClose}>
      <div className="blame mono" tabIndex={0} aria-label={t("줄별 작성자")}>
        {error ? (
          <div className="diff-msg err">{error}</div>
        ) : !lines ? (
          <div className="diff-msg">
            <Spinner /> {t("불러오는 중")}
          </div>
        ) : (
          <>
            {lines.map((l, i) => {
              const first = i === 0 || lines[i - 1].sha !== l.sha;
              // git blame marks work-tree lines with an all-zero sha and "Not Committed Yet".
              const uncommitted = /^0+$/.test(l.sha);
              const segs = (ready && highlightLine(lang, l.text)) || [{ text: l.text, cls: "" }];
              return (
                <div key={i} className={cx("bl", first && "first")}>
                  <span className="bl-who">
                    {first && (
                      <button type="button" className="bl-sha" disabled={uncommitted} onClick={() => onJump(l.sha)} data-tip={uncommitted ? t("작업 폴더에서 바뀐 줄입니다") : `${l.summary} · ${absTime(l.time)}`}>
                        <span className="mono">{l.sha.slice(0, 7)}</span>
                        <span className="bl-author">{uncommitted ? t("커밋 전") : l.author}</span>
                        <span className="bl-time">{relTime(l.time)}</span>
                      </button>
                    )}
                  </span>
                  <span className="ln">{l.lineNo}</span>
                  <span className="cd">
                    {segs.map((s, k) =>
                      s.cls ? (
                        <span key={k} className={s.cls}>
                          {s.text}
                        </span>
                      ) : (
                        s.text || " "
                      ),
                    )}
                  </span>
                </div>
              );
            })}
            {truncated && <div className="diff-msg trunc">{t("너무 길어서 앞부분만 보여 줍니다.")}</div>}
          </>
        )}
      </div>
    </Frame>
  );
}

export function CompareView({
  sessionId,
  from,
  to,
  fromLabel,
  toLabel,
  onClose,
}: {
  sessionId: string;
  from: string;
  to: string | null;
  fromLabel: string;
  toLabel: string;
  onClose: () => void;
}) {
  const [files, setFiles] = useState<FileChange[] | null>(null);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cur, setCur] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    call(sessionId, { type: "compare", from, to }, "compare")
      .then((r) => {
        if (!alive) return;
        setFiles(r.files);
        setTruncated(r.truncated);
        setCur(r.files[0]?.path ?? null);
      })
      .catch((e) => alive && setError(toRpcError(e).message));
    return () => {
      alive = false;
    };
  }, [sessionId, from, to]);
  const d = useDiff(sessionId, cur ? { target: { type: "range", from, to }, path: cur } : null);
  const fc = files?.find((f) => f.path === cur);
  return (
    <Frame icon={<GitCompare size={15} />} title={t("비교")} sub={`${fromLabel} → ${toLabel}`} ready={!!files} onClose={onClose}>
      <div className="sv-list">
        {error ? (
          <div className="diff-msg err">{error}</div>
        ) : !files ? (
          <div className="diff-msg">
            <Spinner /> {t("불러오는 중")}
          </div>
        ) : files.length === 0 ? (
          <div className="empty-state">
            <b>{t("두 지점의 내용이 같습니다")}</b>
          </div>
        ) : (
          <div className="blk" role="listbox" aria-label={t("바뀐 파일")}>
            <div className="bh">{t("바뀐 파일 {n}개", { n: files.length })}</div>
            {files.map((f) => (
              <FileRow key={f.path} f={f} selected={cur === f.path} onClick={() => setCur(f.path)} />
            ))}
            {truncated && <p className="blk-note">{t("파일이 많아 앞부분만 보여 줍니다")}</p>}
          </div>
        )}
      </div>
      <div className="sv-diff">
        {cur && (
          <DiffView
            diff={d.diff}
            loading={d.loading}
            error={d.error}
            path={cur}
            side={null}
            busy={false}
            sessionId={sessionId}
            revs={{ before: fc?.kind === "added" || fc?.kind === "untracked" ? undefined : from, after: fc?.kind === "deleted" ? undefined : to }}
          />
        )}
      </div>
    </Frame>
  );
}
