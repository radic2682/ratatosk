// Text for the undo/redo buttons, built from the server's UndoEntry kind + detail.
import { t } from "../i18n";
import type { UndoEntry, UndoKind } from "../protocol";

/** What the operation was, as a noun phrase ("커밋", "브랜치 삭제"). */
export function undoKindName(kind: UndoKind): string {
  const names: Record<UndoKind, string> = {
    commit: t("커밋"),
    amend: "Amend",
    checkout: t("전환"),
    createBranch: t("브랜치 만들기"),
    deleteBranch: t("브랜치 삭제"),
    renameBranch: t("브랜치 이름 바꾸기"),
    reset: "Reset",
    merge: "Merge",
    cherryPick: "Cherry-pick",
    revert: "Revert",
    rebase: "Rebase",
    interactiveRebase: t("커밋 정리"),
    stashDrop: t("Stash 삭제"),
    createTag: t("태그 만들기"),
    deleteTag: t("태그 삭제"),
    flowStart: t("Gitflow 시작"),
    flowFinish: t("Gitflow 마무리"),
    applyPatch: t("패치 적용"),
  };
  return names[kind] ?? kind;
}

/** Full commit ids read better short. */
const shortDetail = (d: string) => (/^[0-9a-f]{40,64}$/.test(d) ? d.slice(0, 7) : d);
const withDetail = (s: string, e: UndoEntry) => (e.detail ? `${s}: ${shortDetail(e.detail)}` : s);

/** "커밋 되돌리기: <summary>" */
export const undoLabel = (e: UndoEntry) => withDetail(t("{what} 되돌리기", { what: undoKindName(e.kind) }), e);

/** "커밋 다시 실행: <summary>" */
export const redoLabel = (e: UndoEntry) => withDetail(t("{what} 다시 실행", { what: undoKindName(e.kind) }), e);
