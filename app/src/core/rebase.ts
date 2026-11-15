// Interactive rebase plan helpers (pure, tested).
import { t } from "../i18n";
import type { PlanCommit, PlanLine, RebaseAction, RebaseStep } from "../protocol";

export interface PlanRow extends PlanCommit {
  action: RebaseAction;
  /** reword: the new message; squash: optional combined message. */
  message: string;
  /** Keep-merges plans: the linear segment the commit may move within. */
  segment?: number;
}

/** Commits left after the rebase: picks and rewords; squash/fixup meld, drop removes. Merges stay. */
export const planResultCount = (rows: PlanRow[]) => rows.filter((r) => r.merge || r.action === "pick" || r.action === "reword").length;

/** Problems that keep the start button disabled. With merges kept, each segment is checked on its own. */
export function planIssues(rows: PlanRow[]): string[] {
  const out: string[] = [];
  const picks = rows.filter((r) => !r.merge);
  const segments = new Map<number, PlanRow[]>();
  for (const r of picks) segments.set(r.segment ?? 0, [...(segments.get(r.segment ?? 0) ?? []), r]);
  for (const seg of segments.values()) {
    const first = seg.find((r) => r.action !== "drop");
    if (first && (first.action === "squash" || first.action === "fixup")) {
      out.push(segments.size > 1 ? t("구간마다 첫 커밋은 앞 커밋이 없어 합칠 수 없습니다.") : t("첫 커밋은 앞 커밋이 없어 합칠 수 없습니다."));
      break;
    }
  }
  if (picks.some((r) => r.action === "reword" && !r.message.trim())) out.push(t("메시지를 고칠 커밋에 새 메시지를 적으세요."));
  if (picks.length > 0 && picks.every((r) => r.action === "drop") && !rows.some((r) => r.merge)) out.push(t("모든 커밋을 뺄 수는 없습니다. Reset을 쓰세요."));
  return out;
}

/** The todo list for RebaseInteractive (merge commits are replayed as planned, never listed). */
export function planSteps(rows: PlanRow[]): RebaseStep[] {
  return rows
    .filter((r) => !r.merge)
    .map((r) => ({
      sha: r.sha,
      action: r.action,
      message: r.action === "reword" ? r.message.trim() : r.action === "squash" && r.message.trim() ? r.message.trim() : null,
    }));
}

/** Rows of a keep-merges plan in todo order, each with its segment; label/reset lines are not rows. */
export function planRows(commits: PlanCommit[], lines: PlanLine[] | undefined): PlanRow[] {
  const bySha = new Map(commits.map((c) => [c.sha, c]));
  if (!lines?.length) return commits.map((c) => ({ ...c, action: "pick", message: "" }));
  const out: PlanRow[] = [];
  for (const l of lines) {
    if ((l.kind !== "pick" && l.kind !== "merge") || !l.sha) continue;
    const c = bySha.get(l.sha);
    if (c) out.push({ ...c, merge: l.kind === "merge" || c.merge, action: "pick", message: "", segment: l.segment });
  }
  return out;
}

/** Whether a row may move from `from` to `to`: picks only, within one segment. */
export const canMove = (rows: PlanRow[], from: number, to: number) =>
  to >= 0 && to < rows.length && from !== to && !rows[from].merge && !rows[to].merge && (rows[from].segment ?? 0) === (rows[to].segment ?? 0);
