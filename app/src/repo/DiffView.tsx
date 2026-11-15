import { createContext, useContext, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Columns2, FileDiff as FileDiffIcon, FileWarning, Maximize2, Minus, Plus, Rows2, Scissors, WrapText, X } from "lucide-react";
import { maxLineNo, splitRows } from "../core/diff";
import { isDemo } from "../demo";
import { readJson, writeJson } from "../core/storage";
import { splitPath } from "../core/text";
import { t } from "../i18n";
import type { DiffLine, FileDiff, Hunk } from "../protocol";
import { IconButton, Spinner } from "../ui/primitives";
import { cx } from "../ui/util";

export type HunkAction = { label: string; tip: string; kind: "stage" | "unstage"; run: (hunk: number) => void } | null;

/** The graph pane's element; "크게 보기" renders the diff over it. */
export const DiffHost = createContext<HTMLElement | null>(null);

const WRAP_KEY = "strata.diffWrap";
const MODE_KEY = "strata.diffMode";

interface Props {
  diff: FileDiff | null;
  loading: boolean;
  error: string | null;
  path: string;
  hunkAction: HunkAction;
  busyHunk: number | null;
}

export function DiffView(p: Props) {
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

  return (
    <div className="diff">
      <div className="diff-hd">
        <FileDiffIcon size={13} />
        <span className="diff-name" data-tip={p.path}>
          {p.diff?.oldPath ? `${splitPath(p.diff.oldPath).name} → ${name}` : name}
        </span>
        {firstLine != null && <span className="diff-meta">· {t("{n}번째 줄", { n: firstLine })}</span>}
        <span className="flex1" />
        {hasLines && (
          <>
            <IconButton tip={wrap ? t("줄 바꿈 끄기") : t("줄 바꿈")} className="sm" active={wrap} aria-pressed={wrap} onClick={toggleWrap}>
              <WrapText size={13} />
            </IconButton>
            {host && (
              <IconButton tip={t("크게 보기")} className="sm" onClick={() => setBig(true)}>
                <Maximize2 size={13} />
              </IconButton>
            )}
          </>
        )}
      </div>
      <DiffBody {...p} wrap={wrap} mode="inline" twoCols={false} />
      {big && host && createPortal(<DiffOverlay {...p} onClose={() => setBig(false)} />, host)}
    </div>
  );
}

function DiffOverlay(p: Props & { onClose: () => void }) {
  const [mode, setMode] = useState<"split" | "inline">(() => readJson<"split" | "inline">(MODE_KEY, "split"));
  const [wrap, setWrap] = useState(() => readJson<boolean>(WRAP_KEY, false));
  const { onClose } = p;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing && !document.querySelector(".scrim")) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const pick = (m: "split" | "inline") => {
    setMode(m);
    writeJson(MODE_KEY, m);
  };
  const total = p.diff?.hunks.reduce(
    (a, h) => {
      for (const l of h.lines) {
        if (l.kind === "add") a.add++;
        else if (l.kind === "remove") a.del++;
      }
      return a;
    },
    { add: 0, del: 0 },
  );
  return (
    <div className="diff-overlay" role="dialog" aria-label={t("바뀐 내용")}>
      <div className="dov-head">
        <FileDiffIcon size={15} />
        <span className="dov-path selectable" data-tip={p.path}>
          {p.diff?.oldPath ? `${p.diff.oldPath} → ${p.path}` : p.path}
        </span>
        {total && (
          <span className="pm mono">
            {total.add > 0 && <span className="plus">+{total.add}</span>}
            {total.del > 0 && <span className="minus">-{total.del}</span>}
          </span>
        )}
        <span className="flex1" />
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
        <IconButton tip={t("닫기")} kbd="Esc" onClick={onClose} data-autofocus>
          <X size={16} />
        </IconButton>
      </div>
      <DiffBody {...p} wrap={mode === "split" || wrap} mode={mode} twoCols big />
    </div>
  );
}

function DiffBody({
  diff,
  loading,
  error,
  hunkAction,
  busyHunk,
  wrap,
  mode,
  twoCols,
  big,
}: Props & { wrap: boolean; mode: "split" | "inline"; twoCols: boolean; big?: boolean }) {
  if (loading && !diff)
    return (
      <div className="diff-msg">
        <Spinner /> {t("불러오는 중")}
      </div>
    );
  if (error) return <div className="diff-msg err">{error}</div>;
  if (!diff) return null;
  if (diff.binary)
    return (
      <div className="diff-msg">
        <FileWarning size={15} />
        {t("바이너리 파일이라 바뀐 내용을 보여 줄 수 없습니다.")}
      </div>
    );
  if (diff.hunks.length === 0) return <div className="diff-msg">{t("내용은 같고 권한이나 모드만 바뀌었습니다.")}</div>;
  const digits = String(maxLineNo(diff.hunks)).length;
  return (
    <div className={cx("diff-body", wrap && "wrap", big && "big", mode)} style={{ ["--ln" as string]: `${Math.max(3, digits) + 1}ch` }}>
      <div className="diff-lines mono">
        {diff.hunks.map((h, hi) => (
          <div key={hi} className="hunk">
            <HunkHead h={h} hi={hi} action={hunkAction} busy={busyHunk} />
            {mode === "split" ? (
              splitRows(h).map((r, i) => (
                <div key={i} className="srow">
                  <Cell line={r.left} side="old" />
                  <Cell line={r.right} side="new" />
                </div>
              ))
            ) : (
              h.lines.map((l, li) => <Line key={li} l={l} twoCols={twoCols} />)
            )}
          </div>
        ))}
        {diff.truncated && (
          <div className="diff-msg trunc">
            <Scissors size={14} />
            {t("너무 길어서 앞부분만 보여 줍니다.")}
          </div>
        )}
      </div>
    </div>
  );
}

function HunkHead({ h, hi, action, busy }: { h: Hunk; hi: number; action: HunkAction; busy: number | null }) {
  return (
    <div className="hunk-hd">
      <span className="hunk-title">{h.header}</span>
      {action && (
        <button type="button" className={cx("hunk-btn", action.kind)} data-tip={action.tip} disabled={busy !== null} onClick={() => action.run(hi)}>
          {busy === hi ? <Spinner size={12} /> : action.kind === "stage" ? <Plus size={12} /> : <Minus size={12} />}
          {action.label}
        </button>
      )}
    </div>
  );
}

const lineCls = (l: DiffLine) => cx("dl", l.kind === "add" && "add", l.kind === "remove" && "del", l.kind === "noNewline" && "nonl");
const sign = (l: DiffLine) => (l.kind === "add" ? "+" : l.kind === "remove" ? "-" : " ");
const text = (l: DiffLine) => (l.kind === "noNewline" ? t("파일 끝에 줄바꿈 없음") : l.text || " ");

function Line({ l, twoCols }: { l: DiffLine; twoCols: boolean }) {
  return (
    <div className={lineCls(l)}>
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
      <span className="cd">{text(l)}</span>
    </div>
  );
}

function Cell({ line, side }: { line: DiffLine | null; side: "old" | "new" }) {
  if (!line) return <div className="scell empty" />;
  const no = side === "old" ? line.oldNo : line.newNo;
  return (
    <div className={cx("scell", lineCls(line))}>
      <span className="gut">
        <span className="ln">{no ?? ""}</span>
        <span className="sg">{sign(line)}</span>
      </span>
      <span className="cd">{text(line)}</span>
    </div>
  );
}
