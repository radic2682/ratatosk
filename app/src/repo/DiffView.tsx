import { createContext, Fragment, lazy, memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { FileDiff as FileDiffIcon, FileWarning, HardDrive, Minus, Plus, Scissors, Space, Trash2, WrapText } from "lucide-react";
import { call, toRpcError } from "../bridge";
import { emptyDiffMessage } from "../core/changes";
import { maxLineNo, splitRows } from "../core/diff";
import { imageMime, languageFor } from "../core/highlight";
import { clickLine, type LineSel } from "../core/lines";
import { readJson, writeJson } from "../core/storage";
import { fmtBytes, splitPath } from "../core/text";
import { markRanges, wordDiff, type Range } from "../core/wordDiff";
import { t } from "../i18n";
import type { ChangeKind, DiffLine, FileDiff, Hunk } from "../protocol";
import { IconButton, Spinner } from "../ui/primitives";
import { highlightLine, useSyntaxReady } from "../ui/syntax";
import { cx } from "../ui/util";

/** The diff over the graph pane loads on demand (prefetched when a repo opens). */
export const DiffOverlay = lazy(() => import("./DiffOverlay").then((m) => ({ default: m.DiffOverlay })));

/** The graph pane's element; the diff of a picked file and the compare/history views render over it. */
export const DiffHost = createContext<HTMLElement | null>(null);

export const WRAP_KEY = "ratatosk.diffWrap";
export const MODE_KEY = "ratatosk.diffMode";

export type HunkAction = "stage" | "unstage" | "discard";

/** Things attached to single lines (PR review comments). Inline mode only. */
export interface LineNotes {
  /** Shown under the line. */
  after: (l: DiffLine) => ReactNode;
  /** A button in the gutter and, on right-click, the line's menu. */
  add?: { label: string; run: (l: DiffLine) => void; menu: (e: React.MouseEvent, l: DiffLine) => void };
}

export interface DiffProps {
  notes?: LineNotes;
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
  /** The file's change kind, when known; picks the message for a diff without hunks. */
  kind?: ChangeKind;
  /** Whole-file line counts from the file list; a truncated diff only holds part of them. */
  counts?: { added: number | null; removed: number | null };
}

/** The compact diff inside the history, blame and compare views. */
export function DiffView(p: DiffProps) {
  const [wrap, setWrap] = useState(() => readJson<boolean>(WRAP_KEY, false));
  const { name } = splitPath(p.path);
  const firstLine = p.diff?.hunks[0]?.newStart;
  const hasLines = !!p.diff && !p.diff.binary && p.diff.hunks.length > 0;
  const toggleWrap = () => {
    setWrap(!wrap);
    writeJson(WRAP_KEY, !wrap);
  };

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
      </div>
      <DiffBody {...p} wrap={wrap} mode="inline" twoCols={false} />
    </div>
  );
}

export type BodyProps = DiffProps & { wrap: boolean; mode: "split" | "inline"; twoCols: boolean; big?: boolean };

/**
 * Container units count the scroll box's own scrollbar, so the full-width sticky rows (hunk
 * headers, the truncation note) subtract its width, kept in --sb as it comes and goes.
 */
function useScrollbarWidth() {
  const ro = useRef<ResizeObserver | null>(null);
  return useCallback((el: HTMLDivElement | null) => {
    ro.current?.disconnect();
    ro.current = null;
    if (!el) return;
    const set = () => el.style.setProperty("--sb", `${el.offsetWidth - el.clientWidth}px`);
    set();
    ro.current = new ResizeObserver(set);
    ro.current.observe(el);
  }, []);
}

export function DiffBody(p: BodyProps) {
  const { diff, loading, error } = p;
  const sbRef = useScrollbarWidth();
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
  if (diff.lfs) {
    // The diff is of LFS pointer texts: show what the file is, and the image itself when it is one.
    const size = (sign: "add" | "remove") => {
      for (const h of diff.hunks) for (const l of h.lines) if (l.kind === sign && /^size \d+$/.test(l.text.trim())) return Number(l.text.trim().slice(5));
      return null;
    };
    const before = size("remove");
    const after = size("add");
    return (
      <>
        <div className="diff-msg lfs">
          <HardDrive size={15} />
          {before !== null && after !== null
            ? t("Git LFS 파일 {a}에서 {b}로 바뀜", { a: fmtBytes(before), b: fmtBytes(after) })
            : t("Git LFS 파일 ({size})", { size: fmtBytes(after ?? before ?? 0) })}
        </div>
        {imageMime(p.path) && p.sessionId && p.revs && <ImageDiff diff={diff} path={p.path} sessionId={p.sessionId} revs={p.revs} big={p.big} />}
      </>
    );
  }
  if (diff.binary) {
    if (imageMime(p.path) && p.sessionId && p.revs) return <ImageDiff diff={diff} path={p.path} sessionId={p.sessionId} revs={p.revs} big={p.big} />;
    return (
      <div className="diff-msg">
        <FileWarning size={15} />
        {t("바이너리 파일이라 바뀐 내용을 보여 줄 수 없습니다.")}
      </div>
    );
  }
  if (diff.hunks.length === 0) return <div className="diff-msg">{emptyDiffMessage(p.kind, !!p.ignoreWs)}</div>;
  const digits = String(maxLineNo(diff.hunks)).length;
  // Staging is offered only for complete hunks of a work-tree diff with whitespace shown.
  const interactive = p.side !== null && !p.ignoreWs && !!p.onHunk;
  return (
    <div
      ref={sbRef}
      className={cx("diff-body", p.wrap && "wrap", p.big && "big", p.mode)}
      style={{ ["--ln" as string]: `${Math.max(3, digits) + 1}ch` }}
      // The big view's scroller takes focus, so arrow keys and Page Up/Down scroll the code.
      tabIndex={p.big ? 0 : undefined}
      aria-label={p.big ? t("바뀐 내용") : undefined}
    >
      <div className="diff-lines mono">
        {diff.hunks.map((h, hi) => {
          const prev = diff.hunks[hi - 1];
          const hidden = prev ? h.oldStart - (prev.oldStart + prev.oldLines) : 0;
          return (
            <Fragment key={h.id || hi}>
              {hidden > 0 && (
                <div className="hunk-gap" aria-hidden="true">
                  <span>{t("바뀌지 않은 줄 {n}개", { n: hidden })}</span>
                </div>
              )}
              <HunkView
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
                notes={p.notes}
                clearSel={() => setSel(null)}
              />
            </Fragment>
          );
        })}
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

/** "@@ -1,4 +1,4 @@ context": the range as a pill, the context beside it; the raw header stays in the tooltip. */
function HunkTitle({ header, picked }: { header: string; picked: number | null }) {
  if (picked !== null) return <span className="hunk-title picked-n">{t("줄 {n}개 선택함", { n: picked })}</span>;
  // The range shows without git's @@ marks; the raw line stays in the tooltip.
  const m = /^@@\s*([^@]*?)\s*@@\s*(.*)$/.exec(header);
  if (!m) return <span className="hunk-title">{header}</span>;
  return (
    <span className="hunk-title" data-tip={header}>
      <span className="hunk-range mono">{m[1]}</span>
      {m[2] && <span className="hunk-ctx">{m[2]}</span>}
    </span>
  );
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
  notes,
  clearSel,
}: {
  notes?: LineNotes;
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
  // Side-by-side rows, with each line's index in the hunk (a map: indexOf per row is quadratic).
  const rows = useMemo(() => {
    if (mode !== "split") return null;
    const at = new Map<DiffLine, number>();
    h.lines.forEach((l, i) => at.set(l, i));
    return splitRows(h).map((r) => ({ left: r.left, right: r.right, li: r.left ? at.get(r.left)! : -1, ri: r.right ? at.get(r.right)! : -1 }));
  }, [h, mode]);
  const selected = new Set(sel ?? []);
  const pick = (li: number, l: DiffLine | null) => (onLineClick && l && (l.kind === "add" || l.kind === "remove") ? (shift: boolean) => onLineClick(hi, li, shift) : null);
  const stageKind: HunkAction = side === "staged" ? "unstage" : "stage";
  return (
    <div className="hunk">
      <div className="hunk-hd">
        <HunkTitle header={h.header} picked={sel ? sel.length : null} />
        {side && sel && onLines && (
          <>
            <button type="button" className="hunk-btn" disabled={busy} onClick={() => onLines(hi, h, sel, stageKind)} data-tip={side === "staged" ? t("선택한 줄만 빼기") : t("선택한 줄만 스테이징")}>
              {side === "staged" ? <Minus size={12} /> : <Plus size={12} />}
              {side === "staged" ? t("선택한 줄 빼기") : t("선택한 줄 스테이징")}
            </button>
            {side === "unstaged" && (
              <button type="button" className="hunk-btn danger" disabled={busy} onClick={() => onLines(hi, h, sel, "discard")}>
                <Trash2 size={12} />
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
                <Trash2 size={12} />
              </button>
            )}
            <button type="button" className={cx("hunk-btn", stageKind)} disabled={busy} data-tip={side === "staged" ? t("이 부분 빼기") : t("이 부분 스테이징")} onClick={() => onHunk(hi, h, stageKind)}>
              {busy ? <Spinner size={12} /> : side === "staged" ? <Minus size={12} /> : <Plus size={12} />}
              {side === "staged" ? t("빼기") : t("스테이징")}
            </button>
          </>
        )}
      </div>
      {rows
        ? rows.map((r, i) => (
            <div key={i} className="srow">
              <Cell line={r.left} side="old" lang={lang} ranges={words.get(r.li)} selected={selected.has(r.li)} onClick={pick(r.li, r.left)} />
              <Cell line={r.right} side="new" lang={lang} ranges={words.get(r.ri)} selected={selected.has(r.ri)} onClick={pick(r.ri, r.right)} />
            </div>
          ))
        : h.lines.map((l, li) => (
            <Fragment key={li}>
              <Line
                l={l}
                twoCols={twoCols}
                lang={lang}
                ranges={words.get(li)}
                selected={selected.has(li)}
                onClick={pick(li, l)}
                add={l.kind === "noNewline" ? undefined : notes?.add}
              />
              {notes?.after(l)}
            </Fragment>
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
  add,
}: {
  add?: LineNotes["add"];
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
      onContextMenu={add ? (e) => add.menu(e, l) : undefined}
    >
      <span className="gut">
        {add && (
          <button type="button" className="ln-add" aria-label={add.label} data-tip={add.label} onClick={() => add.run(l)}>
            <Plus size={11} strokeWidth={2.5} />
          </button>
        )}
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

function Cell({
  line,
  side,
  lang,
  ranges,
  selected,
  onClick,
}: {
  line: DiffLine | null;
  side: "old" | "new";
  lang: string | null;
  ranges?: Range[];
  selected: boolean;
  onClick: ((shift: boolean) => void) | null;
}) {
  if (!line) return <div className="scell empty" />;
  const no = side === "old" ? line.oldNo : line.newNo;
  return (
    <div
      className={cx("scell", lineCls(line), onClick && "pickable", selected && "picked")}
      onClick={onClick ? (e) => onClick(e.shiftKey) : undefined}
      role={onClick ? "checkbox" : undefined}
      aria-checked={onClick ? selected : undefined}
    >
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
/** An LFS object the server doesn't have: its size instead of the content. */
function LfsBox({ size }: { size: number }) {
  return (
    <span className="lfs-box" data-tip={t("서버에 LFS 객체가 없어 포인터만 있습니다")}>
      <HardDrive size={16} />
      {t("LFS 파일 ({size})", { size: fmtBytes(size) })}
    </span>
  );
}

function ImageDiff({
  diff,
  path,
  sessionId,
  revs,
  big,
}: {
  /** A new diff object means the file was read again: load the images again too. */
  diff: FileDiff;
  path: string;
  sessionId: string;
  revs: { before: string | null | undefined; after: string | null | undefined };
  big?: boolean;
}) {
  const mime = imageMime(path)!;
  const [imgs, setImgs] = useState<{ before?: string | null; after?: string | null; error?: string; tooBig?: boolean }>({});
  useEffect(() => {
    let alive = true;
    const get = async (rev: string | null | undefined, path: string) => {
      if (rev === undefined) return null;
      let r;
      try {
        r = await call(sessionId, { type: "blob", rev, path, maxBytes: IMAGE_MAX }, "blob");
      } catch (e) {
        // Not there on this side (an added or deleted file).
        if (toRpcError(e).code === "notFound") return null;
        throw e;
      }
      // An LFS pointer whose object isn't on the server: say so instead of a broken image.
      if (r.lfs && !r.lfs.smudged) return `lfs:${r.lfs.size}`;
      if (r.truncated) throw { tooBig: true };
      return `data:${mime};base64,${r.data}`;
    };
    Promise.all([get(revs.before, diff.oldPath ?? path), get(revs.after, path)])
      .then(([before, after]) => alive && setImgs({ before, after }))
      .catch((e) => alive && setImgs(e?.tooBig ? { tooBig: true } : { error: toRpcError(e).message }));
    return () => {
      alive = false;
    };
  }, [sessionId, path, revs.before, revs.after, mime, diff]);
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
        <div className="imgbox">{imgs.before?.startsWith("lfs:") ? <LfsBox size={Number(imgs.before.slice(4))} /> : imgs.before ? <img src={imgs.before} alt={t("이전")} /> : <span className="dim">{t("없음")}</span>}</div>
      </figure>
      <figure>
        <figcaption>{t("이후")}</figcaption>
        <div className="imgbox">{imgs.after?.startsWith("lfs:") ? <LfsBox size={Number(imgs.after.slice(4))} /> : imgs.after ? <img src={imgs.after} alt={t("이후")} /> : <span className="dim">{t("없음")}</span>}</div>
      </figure>
    </div>
  );
}
