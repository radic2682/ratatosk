// The toolbar chip for the early conflict warning and its popover (file → branches and authors),
// plus the small tag on matching rows of the changes list.
import { useCallback, useRef, useState } from "react";
import { RefreshCw, TriangleAlert } from "lucide-react";
import { agoTime } from "../core/time";
import { splitPath } from "../core/text";
import { t } from "../i18n";
import { IconButton, Spinner, useDismiss } from "../ui/primitives";
import { cx } from "../ui/util";
import { MAX_BRANCHES, touchLabel, type Touch } from "./overlap";
import type { OverlapState } from "./useOverlap";
import "./overlap.css";

export function OverlapChip({ state, compact, onRefresh, onPick }: { state: OverlapState; compact: boolean; onRefresh: () => void; onPick?: (path: string) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, ref, close);
  const n = state.files.size;
  if (!n) return null;
  const label = t("다른 브랜치와 겹치는 파일 {n}개", { n });
  return (
    <div className="ov-wrap" ref={ref}>
      <button
        type="button"
        className={cx("ov-chip", open && "on")}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={label}
        data-tip={compact ? label : t("내가 바꾼 파일을 다른 브랜치에서도 바꿨습니다")}
        data-tip-pos="below"
        onClick={() => setOpen(!open)}
      >
        <TriangleAlert size={13} />
        <span>{compact ? n : label}</span>
      </button>
      {open && (
        <div className="ov-pop" role="dialog" aria-label={label}>
          <div className="ov-head">
            <b>{label}</b>
            <span className="flex1" />
            <IconButton tip={t("다시 확인")} className="sm" disabled={state.running} onClick={onRefresh}>
              {state.running ? <Spinner size={13} /> : <RefreshCw size={13} />}
            </IconButton>
          </div>
          <div className="ov-list">
            {[...state.files.entries()].map(([path, touches]) => {
              const { dir, name } = splitPath(path);
              return (
                <button
                  key={path}
                  type="button"
                  className="ov-item"
                  data-tip={path.length > 44 ? path : undefined}
                  onClick={() => {
                    onPick?.(path);
                    setOpen(false);
                  }}
                >
                  <span className="ov-path">
                    <span className="p">{dir}</span>
                    <span className="n">{name}</span>
                  </span>
                  <span className="ov-who">
                    {touches.map((x) => (
                      <span key={x.branch} className="ov-br">
                        {x.branch}
                        {x.author && <span className="ov-au"> · {x.author}</span>}
                      </span>
                    ))}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="ov-foot">
            {state.total > MAX_BRANCHES
              ? t("최근에 바뀐 원격 브랜치 {n}개와 비교했습니다. 전체 {total}개.", { n: state.compared, total: state.total })
              : t("원격 브랜치 {n}개와 비교했습니다.", { n: state.compared })}
            {state.at ? ` ${t("{when} 확인", { when: agoTime(state.at / 1000) })}` : ""}
            {state.failed ? ` ${t("{n}개는 비교하지 못했습니다.", { n: state.failed })}` : ""}
          </div>
        </div>
      )}
    </div>
  );
}

/** Tag on a changes-list row whose file is also changed on another branch. */
export function OverlapTag({ touches }: { touches: Touch[] }) {
  return (
    <span className="ftag ov-tag" data-tip={t("다른 원격 브랜치에서도 바꾼 파일입니다: {who}", { who: touchLabel(touches) })}>
      <TriangleAlert size={10} />
      {t("겹침")}
    </span>
  );
}
