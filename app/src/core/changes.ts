import type { ChangeKind, ErrorCode, FileChange } from "../protocol";
import { t } from "../i18n";

export const BADGE: Record<ChangeKind, { letter: string; cls: string }> = {
  modified: { letter: "M", cls: "m" },
  added: { letter: "A", cls: "a" },
  untracked: { letter: "U", cls: "u" },
  deleted: { letter: "D", cls: "d" },
  renamed: { letter: "R", cls: "r" },
  copied: { letter: "C", cls: "r" },
  typeChanged: { letter: "T", cls: "m" },
  conflicted: { letter: "!", cls: "x" },
};

export function kindLabel(k: ChangeKind): string {
  switch (k) {
    case "modified":
      return t("수정");
    case "added":
      return t("추가");
    case "untracked":
      return t("새 파일");
    case "deleted":
      return t("삭제");
    case "renamed":
      return t("이름 바뀜");
    case "copied":
      return t("복사");
    case "typeChanged":
      return t("형식 바뀜");
    case "conflicted":
      return t("충돌");
  }
}

/** Distinct paths across both lists. */
export function changedCount(staged: FileChange[], unstaged: FileChange[]): number {
  return new Set([...staged, ...unstaged].map((f) => f.path)).size;
}

/** What to do next, by error code. */
export function errorHint(code: ErrorCode, message = ""): string {
  if (/\[rejected\][\s\S]*(non-fast-forward|fetch first)/.test(message)) return t("원격에 새 커밋이 있습니다. 먼저 Pull하세요.");
  if (/could not read Username|Authentication failed|Permission denied \(publickey/.test(message)) return t("서버에서 원격 저장소 인증에 실패했습니다. 서버의 git 인증 설정을 확인하세요.");
  switch (code) {
    case "conflict":
      return t("충돌을 먼저 풀고 다시 시도하세요.");
    case "gitFailed":
      return t("git이 거절했습니다. 자세히를 열어 이유를 확인하세요.");
    case "notFound":
      return t("이미 바뀌었을 수 있습니다. 새로 고친 뒤 다시 시도하세요.");
    case "notARepo":
      return t("git 저장소가 아닙니다. 다른 폴더를 고르세요.");
    case "noRepo":
      return t("저장소를 다시 여세요.");
    case "badRequest":
      return t("입력한 값을 확인하세요.");
    case "cancelled":
      return t("취소했습니다.");
    case "disconnected":
      return t("서버 연결이 끊겼습니다.");
    default:
      return t("연결을 확인하고 다시 시도하세요.");
  }
}
