// Interactive rebase plan helpers (pure, tested).
import { t } from "../i18n";
import type { PlanCommit, RebaseAction, RebaseStep } from "../protocol";

export interface PlanRow extends PlanCommit {
  action: RebaseAction;
  /** reword: the new message; squash: optional combined message. */
  message: string;
}

/** Commits left after the rebase: picks and rewords; squash/fixup meld, drop removes. */
export const planResultCount = (rows: PlanRow[]) => rows.filter((r) => r.action === "pick" || r.action === "reword").length;

/** Problems that keep the start button disabled. */
export function planIssues(rows: PlanRow[]): string[] {
  const out: string[] = [];
  const first = rows.find((r) => r.action !== "drop");
  if (first && (first.action === "squash" || first.action === "fixup")) out.push(t("첫 커밋은 앞 커밋이 없어 합칠 수 없습니다."));
  if (rows.some((r) => r.action === "reword" && !r.message.trim())) out.push(t("메시지를 고칠 커밋에 새 메시지를 적으세요."));
  if (rows.length > 0 && rows.every((r) => r.action === "drop")) out.push(t("모든 커밋을 뺄 수는 없습니다. Reset을 쓰세요."));
  return out;
}

/** The todo list for RebaseInteractive. */
export function planSteps(rows: PlanRow[]): RebaseStep[] {
  return rows.map((r) => ({
    sha: r.sha,
    action: r.action,
    message: r.action === "reword" ? r.message.trim() : r.action === "squash" && r.message.trim() ? r.message.trim() : null,
  }));
}
