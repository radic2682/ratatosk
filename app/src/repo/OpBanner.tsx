// Banner over the graph while a merge/rebase/cherry-pick/revert is in progress.
import { GitMerge } from "lucide-react";
import { operationName } from "../core/commit";
import { t } from "../i18n";
import { Button } from "../ui/primitives";

export function OpBanner({
  operation,
  conflicts,
  busy,
  onAction,
  onMergeEditor,
}: {
  operation: string;
  conflicts: number;
  busy: boolean;
  onAction: (a: "continue" | "skip" | "abort") => void;
  /** Opens the merge editor on the first conflicted text file (absent when there is none). */
  onMergeEditor?: () => void;
}) {
  const canSkip = operation !== "merge";
  return (
    <div className="op-bar" role="status">
      <GitMerge size={15} />
      <b>{t("{op} 중", { op: operationName(operation) })}</b>
      <span className="op-bar-d">{conflicts ? t("충돌 파일 {n}개. 고친 뒤 스테이징하거나 우리 것/상대 것을 고르세요.", { n: conflicts }) : t("충돌을 모두 풀었습니다. 계속하면 끝납니다.")}</span>
      <span className="flex1" />
      {onMergeEditor && (
        <Button variant="primary" className="xs" disabled={busy} onClick={onMergeEditor}>
          {t("병합 편집기")}
        </Button>
      )}
      {/* Solving comes first: Continue is the main button once nothing is in conflict. */}
      <Button variant={conflicts ? "default" : "primary"} className="xs" disabled={busy || conflicts > 0} tip={conflicts ? t("충돌을 먼저 푸세요") : undefined} onClick={() => onAction("continue")}>
        {t("계속")}
      </Button>
      {canSkip && (
        <Button className="xs" disabled={busy} onClick={() => onAction("skip")}>
          {t("건너뛰기")}
        </Button>
      )}
      <Button className="xs" disabled={busy} onClick={() => onAction("abort")}>
        {t("중단")}
      </Button>
    </div>
  );
}
