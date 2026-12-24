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
  stuck,
}: {
  /** `git am` stopped with nothing to commit: the patch did not fit. */
  stuck?: boolean;
  /** "squash" is not one of git's operations: a `merge --squash` waiting for its commit. */
  operation: string;
  conflicts: number;
  busy: boolean;
  onAction: (a: "continue" | "skip" | "abort") => void;
  /** Opens the merge editor on the first conflicted text file (absent when there is none). */
  onMergeEditor?: () => void;
}) {
  const canSkip = operation !== "merge";
  if (operation === "squash")
    return (
      <div className="op-bar" role="status">
        <GitMerge size={15} />
        <b>Squash Merge</b>
        <span className="op-bar-d">{conflicts ? t("충돌 파일 {n}개. 고친 뒤 스테이징하고 커밋하세요.", { n: conflicts }) : t("확인하고 커밋하면 끝납니다.")}</span>
        <span className="flex1" />
        {onMergeEditor && (
          <Button variant="primary" className="xs" disabled={busy} onClick={onMergeEditor}>
            {t("병합 편집기")}
          </Button>
        )}
        <Button className="xs" disabled={busy} onClick={() => onAction("abort")}>
          {t("중단")}
        </Button>
      </div>
    );
  const blocked = conflicts > 0 || !!stuck;
  return (
    <div className="op-bar" role="status">
      <GitMerge size={15} />
      <b>{t("{op} 중", { op: operationName(operation) })}</b>
      <span className="op-bar-d">{conflicts ? t("충돌 파일 {n}개. 고친 뒤 스테이징하거나 우리 것/상대 것을 고르세요.", { n: conflicts }) : stuck ? t("패치가 맞지 않아 멈췄습니다. 건너뛰거나 중단하세요.") : t("충돌을 모두 풀었습니다. 계속하면 끝납니다.")}</span>
      <span className="flex1" />
      {onMergeEditor && (
        <Button variant="primary" className="xs" disabled={busy} onClick={onMergeEditor}>
          {t("병합 편집기")}
        </Button>
      )}
      {/* Solving comes first: Continue is the main button once nothing is in conflict. */}
      <Button variant={blocked ? "default" : "primary"} className="xs" disabled={busy || blocked} tip={conflicts ? t("충돌을 먼저 푸세요") : undefined} onClick={() => onAction("continue")}>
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
