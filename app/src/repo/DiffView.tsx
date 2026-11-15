import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Columns2, FileDiff as FileDiffIcon, FileWarning, Maximize2, Minus, Plus, Rows2, Scissors, Space, Undo2, WrapText, X } from "lucide-react";
import { call, toRpcError } from "../bridge";
import { maxLineNo, splitRows } from "../core/diff";
import { imageMime, languageFor } from "../core/highlight";
import { clickLine, type LineSel } from "../core/lines";
import { readJson, writeJson } from "../core/storage";
import { splitPath } from "../core/text";
import { markRanges, wordDiff, type Range } from "../core/wordDiff";
import { isDemo } from "../demo";
import { t } from "../i18n";
import type { DiffLine, FileDiff, Hunk } from "../protocol";
import { IconButton, Spinner } from "../ui/primitives";
import { highlightLine, useSyntaxReady } from "../ui/syntax";
import { cx } from "../ui/util";

/** The graph pane's element; "크게 보기" and the compare/history views render over it. */
export const DiffHost = createContext<HTMLElement | null>(null);

const WRAP_KEY = "strata.diffWrap";
const MODE_KEY = "strata.diffMode";

export type HunkAction = "stage" | "unstage" | "discard";

export interface DiffProps {
  diff: FileDiff | null;
  loading: boolean;
  error: string | null;
  path: string;
  /** Which side a work-tree diff shows; null = read-only (commit, compare). */
  side: "unstaged" | "staged" | null;
  /** A mutation is running or the diff on screen is older than it: actions wait. */
  busy: boolean;
  onHunk?: (index: number, hunk: Hunk, action: HunkAction) => void;
  onLines?: (index: number, hunk: Hunk, lines: number[], action: HunkAction) => void;
  ignoreWs?: boolean;
  onToggleWs?: () => void;
  /** For image diffs: revisions of the old and new blob (null = work tree, ":" = index, undefined = none). */
  sessionId?: string;
  revs?: { before: string | null | undefined; after: string | null | undefined };
  /** Bumping this opens 크게 보기 (from a file's context menu). */
  bigNonce?: number;
}

export function DiffView(p: DiffProps) {
  const host = useContext(DiffHost);
  const [wrap, setWrap] = useState(() => readJson<boolean>(WRAP_KEY, false));
  const [big, setBig] = useState(() => isDemo("bigdiff"));
  const { name } = splitPath(p.path);
  const firstLine = p.diff?.hunks[0]?.newStart;
  const hasLines = !!p.diff && !p.diff.binary && p.diff.hunks.length > 0;
  const toggleWrap = () => {
    setWrap(!wrap);
    writeJson(WRAP_KEY, !wrap);
  };
  useEffect(() => {
    if (p.bigNonce) setBig(true);
  }, [p.bigNonce]);

  return (
    <div className="diff">
      <div className="diff-hd">
        <FileDiffIcon size={13} />
        <span className="diff-name" data-tip={p.path}>
          {p.diff?.oldPath ? `${splitPath(p.diff.oldPath).name} → ${name}` : name}
        </span>
        {firstLine != null && <span className="diff-meta">· {t("{n}번째 줄", { n: firstLine })}</span>}
        <span className="flex1" />
        {p.onToggleWs && (
          <IconButton tip={t("공백 무시")} className="sm" active={p.ignoreWs} aria-pressed={!!p.ignoreWs} onClick={p.onToggleWs}>
            <Space size={13} />
          </IconButton>
        )}
        {hasLines && (
          <IconButton tip={wrap ? t("줄 바꿈 끄기") : t("줄 바꿈")} className="sm" active={wrap} aria-pressed={wrap} onClick={toggleWrap}>
            <WrapText size={13} />
          </IconButton>
        )}
        {host && (hasLines || p.diff?.binary) && (
          <IconButton tip={t("크게 보기")} className="sm" onClick={() => setBig(true)}>
            <Maximize2 size={13} />
          </IconButton>
        )}
      </div>
      <DiffBody {...p} wrap={wrap} mode="inline" twoCols={false} />
      {big && host && createPortal(<DiffOverlay {...p} onClose={() => setBig(false)} />, host)}
    </div>
  );
}

/** Same diff over the graph pane, with side-by-side and inline modes. */
export function DiffOverlay(p: DiffProps & { onClose: () => void; title?: string }) {
  const [mode, setMode] = useState<"split" | "inline">(() => readJson<"split" | "inline">(MODE_KEY, "split"));
  const [wrap, setWrap] = useState(() => readJson<boolean>(WRAP_KEY, false));
  const ref = useRef<HTMLDivElement>(null);
  const { onClose } = p;
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    ref.current?.querySelector<HTMLElement>(".dov-close")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || document.querySelector(".scrim")) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (e.key === "Tab" && ref.current) {
        // Keep focus inside the overlay.
        const items = [...ref.current.querySelectorAll<HTMLElement>("button:not(:disabled),[tabindex='0']")];
        if (!items.length) return;
        const i = items.indexOf(document.activeElement as HTMLElement);
        if (e.shiftKey && i <= 0) (e.preventDefault(), items[items.length - 1].focus());
        else if (!e.shiftKey && (i === items.length - 1 || i < 0)) (e.preventDefault(), items[0].focus());
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      if (prev?.isConnected) prev.focus();
    };
  }, [onClose]);
  const pick = (m: "split" | "inline") => {
    setMode(m);
    writeJson(MODE_KEY, m);
  };
  const total = useMemo(() => {
    const a = { add: 0, del: 0 };
    for (const h of p.diff?.hunks ?? []) for (const l of h.lines) l.kind === "add" ? a.add++ : l.kind === "remove" ? a.del++ : 0;
    return a;
  }, [p.diff]);
  return (
    <div className="diff-overlay" role="dialog" aria-modal="true" aria-label={p.title ?? t("바뀐 내용")} ref={ref}>
      <div className="dov-head">
        <FileDiffIcon size={15} />
        <span className="dov-path selectable" data-tip={p.path}>
          {p.diff?.oldPath ? `${p.diff.oldPath} → ${p.path}` : p.path}
        </span>
        <span className="pm mono">
          {total.add > 0 && <span className="plus">+{total.add}</span>}
          {total.del > 0 && <span className="minus">-{total.del}</span>}
        </span>
        <span className="flex1" />
        {p.onToggleWs && (
          <IconButton tip={t("공백 무시")} active={p.ignoreWs} aria-pressed={!!p.ignoreWs} onClick={p.onToggleWs}>
            <Space size={15} />
          </IconButton>
        )}
        <div className="seg" role="radiogroup" aria-label={t("보기 방식")}>
          <button type="button" role="radio" aria-checked={mode === "split"} className={cx("seg-b", mode === "split" && "on")} onClick={() => pick("split")}>
            <Columns2 size={13} />
            {t("나란히")}
          </button>
          <button type="button" role="radio" aria-checked={mode === "inline"} className={cx("seg-b", mode === "inline" && "on")} onClick={() => pick("inline")}>
            <Rows2 size={13} />
            {t("한 줄로")}
          </button>
        </div>
        {mode === "inline" && (
          <IconButton
            tip={wrap ? t("줄 바꿈 끄기") : t("줄 바꿈")}
            active={wrap}
            aria-pressed={wrap}
            onClick={() => {
              setWrap(!wrap);
              writeJson(WRAP_KEY, !wrap);
            }}
          >
            <WrapText size={15} />
          </IconButton>
        )}
        <IconButton tip={t("닫기")} kbd="Esc" onClick={onClose} className="dov-close">
          <X size={16} />
        </IconButton>
      </div>
      <DiffBody {...p} wrap={mode === "split" || wrap} mode={mode} twoCols big />
    </div>
  );
}

type BodyProps = DiffProps & { wrap: boolean; mode: "split" | "inline"; twoCols: boolean; big?: boolean };

function DiffBody(p: BodyProps) {
  const { diff, loading, error } = p;
  const [sel, setSel] = useState<LineSel | null>(null);
  const anchor = useRef<number | null>(null);
  const lang = languageFor(p.path);
  const ready = useSyntaxReady(lang);
  // A new diff (after staging, a refresh or another file) clears the selection.
  useEffect(() => setSel(null), [diff]);

  const onLineClick = useCallback(
    (hunk: number, line: number, shift: boolean) => {
      if (!diff) return;
      setSel((cur) => clickLine(cur, diff.hunks, hunk, line, shift, shift ? anchor.current : null));
      if (!shift) anchor.current = line;
    },
    [diff],
  );

  if (loading && !diff)
    return (
      <div className="diff-msg">
        <Spinner /> {t("불러오는 중")}
      </div>
    );
  if (error) return <div className="diff-msg err">{error}</div>;
  if (!diff) return null;
  if (diff.binary) {
    if (imageMime(p.path) && p.sessionId && p.revs) return <ImageDiff path={p.path} sessionId={p.sessionId} revs={p.revs} big={p.big} />;
    return (
      <div className="diff-msg">
        <FileWarning size={15} />
        {t("바이너리 파일이라 바뀐 내용을 보여 줄 수 없습니다.")}
      </div>
    );
  }
  if (diff.hunks.length === 0) return <div className="diff-msg">{p.ignoreWs ? t("공백 말고는 바뀐 내용이 없습니다.") : t("내용은 같고 권한이나 모드만 바뀌었습니다.")}</div>;
  const digits = String(maxLineNo(diff.hunks)).length;
  // Staging is offered only for complete hunks of a work-tree diff with whitespace shown.
  const interactive = p.side !== null && !p.ignoreWs && !!p.onHunk;
  return (
    <div className={cx("diff-body", p.wrap && "wrap", p.big && "big", p.mode)} style={{ ["--ln" as string]: `${Math.max(3, digits) + 1}ch` }}>
      <div className="diff-lines mono">
        {diff.hunks.map((h, hi) => (
          <HunkView
            key={h.id || hi}
            h={h}
            hi={hi}
            mode={p.mode}
            twoCols={p.twoCols}
            lang={ready ? lang : null}
            side={interactive && h.complete ? p.side : null}
            busy={p.busy}
            sel={sel?.hunk === hi ? sel.lines : null}
            onLineClick={interactive && h.complete ? onLineClick : null}
            onHunk={p.onHunk}
            onLines={p.onLines}
            clearSel={() => setSel(null)}
          />
        ))}
        {diff.truncated && (
          <div className="diff-msg trunc">
            <Scissors size={14} />
            {t("너무 길어서 앞부분만 보여 줍니다. 잘린 부분은 파일 단위로만 스테이징할 수 있습니다.")}
          </div>
        )}
      </div>
    </div>
  );
}

/** Word ranges for each changed line of a hunk (paired -/+ runs). */
function wordRanges(h: Hunk): Map<number, Range[]> {
  const out = new Map<number, Range[]>();
  const ls = h.lines;
  let i = 0;
  while (i < ls.length) {
    if (ls[i].kind !== "remove") {
      i++;
      continue;
    }
    const rem: number[] = [];
    const add: number[] = [];
    while (i < ls.length && ls[i].kind === "remove") rem.push(i++);
    while (i < ls.length && ls[i].kind === "add") add.push(i++);
    const n = Math.min(rem.length, add.length);
    for (let k = 0; k < n; k++) {
      const d = wordDiff(ls[rem[k]].text, ls[add[k]].text);
      if (d) {
        out.set(rem[k], d.a);
        out.set(add[k], d.b);
      }
    }
  }
  return out;
}

const HunkView = memo(function HunkView({
  h,
  hi,
  mode,
  twoCols,
  lang,
  side,
  busy,
  sel,
  onLineClick,
  onHunk,
  onLines,
  clearSel,
}: {
  h: Hunk;
  hi: number;
  mode: "split" | "inline";
  twoCols: boolean;
  lang: string | null;
  side: "unstaged" | "staged" | null;
  busy: boolean;
  sel: number[] | null;
  onLineClick: ((hunk: number, line: number, shift: boolean) => void) | null;
  onHunk?: DiffProps["onHunk"];
  onLines?: DiffProps["onLines"];
  clearSel: () => void;
}) {
  const words = useMemo(() => wordRanges(h), [h]);
  const selected = new Set(sel ?? []);
  const stageKind: HunkAction = side === "staged" ? "unstage" : "stage";
  return (
    <div className="hunk">
      <div className="hunk-hd">
        <span className="hunk-title">{sel ? t("줄 {n}개 선택함", { n: sel.length }) : h.header}</span>
        {side && sel && onLines && (
          <>
            <button type="button" className="hunk-btn" disabled={busy} onClick={() => onLines(hi, h, sel, stageKind)} data-tip={side === "staged" ? t("선택한 줄만 빼기") : t("선택한 줄만 스테이징")}>
              {side === "staged" ? <Minus size={12} /> : <Plus size={12} />}
              {side === "staged" ? t("선택한 줄 빼기") : t("선택한 줄 스테이징")}
            </button>
            {side === "unstaged" && (
              <button type="button" className="hunk-btn danger" disabled={busy} onClick={() => onLines(hi, h, sel, "discard")}>
                <Undo2 size={12} />
                {t("선택한 줄 버리기")}
              </button>
            )}
            <button type="button" className="hunk-btn plain" onClick={clearSel}>
              {t("선택 해제")}
            </button>
          </>
        )}
        {side && !sel && onHunk && (
          <>
            {side === "unstaged" && (
              <button type="button" className="hunk-btn danger icon" disabled={busy} data-tip={t("이 부분 버리기")} aria-label={t("이 부분 버리기")} onClick={() => onHunk(hi, h, "discard")}>
                <Undo2 size={12} />
              </button>
            )}
            <button type="button" className={cx("hunk-btn", stageKind)} disabled={busy} data-tip={side === "staged" ? t("이 부분 빼기") : t("이 부분 스테이징")} onClick={() => onHunk(hi, h, stageKind)}>
              {busy ? <Spinner size={12} /> : side === "staged" ? <Minus size={12} /> : <Plus size={12} />}
              {side === "staged" ? t("빼기") : t("스테이징")}
            </button>
          </>
        )}
      </div>
      {mode === "split"
        ? splitRows(h).map((r, i) => (
            <div key={i} className="srow">
              <Cell line={r.left} side="old" lang={lang} ranges={r.left ? words.get(h.lines.indexOf(r.left)) : undefined} />
              <Cell line={r.right} side="new" lang={lang} ranges={r.right ? words.get(h.lines.indexOf(r.right)) : undefined} />
            </div>
          ))
        : h.lines.map((l, li) => (
            <Line
              key={li}
              l={l}
              twoCols={twoCols}
              lang={lang}
              ranges={words.get(li)}
              selected={selected.has(li)}
              onClick={onLineClick && (l.kind === "add" || l.kind === "remove") ? (shift) => onLineClick(hi, li, shift) : null}
            />
          ))}
    </div>
  );
});

const lineCls = (l: DiffLine) => cx("dl", l.kind === "add" && "add", l.kind === "remove" && "del", l.kind === "noNewline" && "nonl");
const sign = (l: DiffLine) => (l.kind === "add" ? "+" : l.kind === "remove" ? "-" : " ");

function Code({ l, lang, ranges }: { l: DiffLine; lang: string | null; ranges?: Range[] }) {
  if (l.kind === "noNewline") return <span className="cd">{t("파일 끝에 줄바꿈 없음")}</span>;
  if (!l.text) return <span className="cd"> </span>;
  const segs = highlightLine(lang, l.text) ?? [{ text: l.text, cls: "" }];
  const marked = markRanges(segs, ranges ?? []);
  return (
    <span className="cd">
      {marked.map((s, i) =>
        s.cls || s.changed ? (
          <span key={i} className={cx(s.cls, s.changed && "wd")}>
            {s.text}
          </span>
        ) : (
          s.text
        ),
      )}
    </span>
  );
}

function Line({
  l,
  twoCols,
  lang,
  ranges,
  selected,
  onClick,
}: {
  l: DiffLine;
  twoCols: boolean;
  lang: string | null;
  ranges?: Range[];
  selected: boolean;
  onClick: ((shift: boolean) => void) | null;
}) {
  return (
    <div
      className={cx(lineCls(l), onClick && "pickable", selected && "picked")}
      onClick={onClick ? (e) => onClick(e.shiftKey) : undefined}
      role={onClick ? "checkbox" : undefined}
      aria-checked={onClick ? selected : undefined}
    >
      <span className="gut">
        {twoCols ? (
          <>
            <span className="ln">{l.oldNo ?? ""}</span>
            <span className="ln">{l.newNo ?? ""}</span>
          </>
        ) : (
          <span className="ln">{l.kind === "remove" ? l.oldNo : l.newNo ?? ""}</span>
        )}
        <span className="sg">{sign(l)}</span>
      </span>
      <Code l={l} lang={lang} ranges={ranges} />
    </div>
  );
}

function Cell({ line, side, lang, ranges }: { line: DiffLine | null; side: "old" | "new"; lang: string | null; ranges?: Range[] }) {
  if (!line) return <div className="scell empty" />;
  const no = side === "old" ? line.oldNo : line.newNo;
  return (
    <div className={cx("scell", lineCls(line))}>
      <span className="gut">
        <span className="ln">{no ?? ""}</span>
        <span className="sg">{sign(line)}</span>
      </span>
      <Code l={line} lang={lang} ranges={ranges} />
    </div>
  );
}

const IMAGE_MAX = 5 * 1024 * 1024;

/** Before/after images from Blob requests (data: URLs; the CSP allows img-src data:). */
function ImageDiff({
  path,
  sessionId,
  revs,
  big,
}: {
  path: string;
  sessionId: string;
  revs: { before: string | null | undefined; after: string | null | undefined };
  big?: boolean;
}) {
  const mime = imageMime(path)!;
  const [imgs, setImgs] = useState<{ before?: string | null; after?: string | null; error?: string; tooBig?: boolean }>({});
  useEffect(() => {
    let alive = true;
    const get = async (rev: string | null | undefined) => {
      if (rev === undefined) return null;
      const r = await call(sessionId, { type: "blob", rev, path, maxBytes: IMAGE_MAX }, "blob");
      if (r.truncated) throw { tooBig: true };
      return `data:${mime};base64,${r.data}`;
    };
    Promise.all([get(revs.before), get(revs.after)])
      .then(([before, after]) => alive && setImgs({ before, after }))
      .catch((e) => alive && setImgs(e?.tooBig ? { tooBig: true } : { error: toRpcError(e).message }));
    return () => {
      alive = false;
    };
  }, [sessionId, path, revs.before, revs.after, mime]);
  if (imgs.tooBig) return <div className="diff-msg">{t("이미지가 5MB보다 커서 보여 줄 수 없습니다.")}</div>;
  if (imgs.error) return <div className="diff-msg err">{imgs.error}</div>;
  if (imgs.before === undefined && imgs.after === undefined)
    return (
      <div className="diff-msg">
        <Spinner /> {t("불러오는 중")}
      </div>
    );
  return (
    <div className={cx("imgdiff", big && "big")}>
      <figure>
        <figcaption>{t("이전")}</figcaption>
        <div className="imgbox">{imgs.before ? <img src={imgs.before} alt={t("이전")} /> : <span className="dim">{t("없음")}</span>}</div>
      </figure>
      <figure>
        <figcaption>{t("이후")}</figcaption>
        <div className="imgbox">{imgs.after ? <img src={imgs.after} alt={t("이후")} /> : <span className="dim">{t("없음")}</span>}</div>
      </figure>
    </div>
  );
}
