// "크게 보기": the diff over the graph pane, with side-by-side and inline modes (lazy chunk).
import { useEffect, useMemo, useRef, useState } from "react";
import { Columns2, FileDiff as FileDiffIcon, Rows2, Space, WrapText, X } from "lucide-react";
import { readJson, writeJson } from "../core/storage";
import { t } from "../i18n";
import { IconButton } from "../ui/primitives";
import { cx } from "../ui/util";
import { DiffBody, MODE_KEY, WRAP_KEY, type DiffProps } from "./DiffView";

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
    if (p.counts && p.counts.added !== null && p.counts.removed !== null) return { add: p.counts.added, del: p.counts.removed };
    const a = { add: 0, del: 0 };
    for (const h of p.diff?.hunks ?? []) for (const l of h.lines) l.kind === "add" ? a.add++ : l.kind === "remove" ? a.del++ : 0;
    return a;
  }, [p.diff, p.counts]);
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

