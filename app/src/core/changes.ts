import type { ChangeKind, ErrorCode, FileChange, SubmoduleStatus } from "../protocol";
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

/** What a diff with no hunks means for a file of this kind. */
export function emptyDiffMessage(kind: ChangeKind | undefined, ignoreWs: boolean): string {
  if (kind === "conflicted") return t("한쪽에서는 지우고 다른 쪽에서는 고친 파일입니다. 우리 것이나 상대 것을 고르세요.");
  if (kind === "untracked" || kind === "added") return t("빈 파일입니다.");
  if (kind === "deleted") return t("빈 파일을 지웠습니다.");
  return ignoreWs ? t("공백 말고는 바뀐 내용이 없습니다.") : t("내용은 같고 권한이나 모드만 바뀌었습니다.");
}

/** `git pull` refused because the branches diverged and no pull strategy is configured. */
export function isDivergentPull(message: string): boolean {
  return /Need to specify how to reconcile divergent branches/.test(message);
}

/**
 * A push git itself refused because the remote branch has commits ours lacks, the one case where
 * Pull (or a forced push) is the way on. A hook or a protected branch answers "[remote rejected]".
 */
export const isPushBehind = (message: string) => /\[rejected\][^\n]*\((non-fast-forward|fetch first|stale info)\)/.test(message);

/** A background fetch that failed only because git may not ask for a password, a passphrase or a host key. */
export const needsPrompt = (message: string) =>
  /could not read (Username|Password|Passphrase)|terminal prompts disabled|user interactivity has been disabled|Host key verification failed|Permission denied \([^)]*(password|keyboard-interactive)/i.test(message);

/** What to do next, by error code. */
export function errorHint(code: ErrorCode, message = ""): string {
  if (/\[rejected\][^\n]*\((non-fast-forward|fetch first)\)/.test(message)) return t("원격에 새 커밋이 있습니다. 먼저 Pull하세요.");
  if (/\[rejected\].*\(stale info\)/.test(message)) return t("마지막으로 Fetch한 뒤 원격이 바뀌어 강제 Push를 멈췄습니다. Fetch해서 원격 커밋을 확인한 뒤 다시 시도하세요.");
  if (/\[rejected\].*\(remote ref updated since checkout\)/.test(message)) return t("원격에 아직 합치지 않은 커밋이 있어 강제 Push를 멈췄습니다. Pull로 합치거나 그 커밋을 먼저 확인하세요.");
  if (isDivergentPull(message)) return t("로컬과 원격 브랜치가 갈라졌습니다. Merge나 Rebase 중 하나를 골라 Pull하세요.");
  if (/would be overwritten by|untracked working tree files would be/.test(message)) return t("바뀐 파일을 덮어쓰게 되어 멈췄습니다. 먼저 커밋하거나 Stash하세요.");
  if (/[Cc]annot (pull with rebase|rebase): You have unstaged changes|Please commit or stash them/.test(message)) return t("작업 중인 변경이 있어 멈췄습니다. 먼저 커밋하거나 Stash하세요.");
  if (/Not possible to fast-forward|fatal: Not possible to fast-forward/.test(message)) return t("Fast-forward할 수 없습니다. Merge나 Rebase 방식으로 Pull하세요.");
  if (/cannot remove a locked working tree/.test(message)) return t("잠긴 작업 트리입니다. 지우려면 바뀐 파일이 있어도 지우기를 켜고 다시 지우세요.");
  if (/transport .file. not allowed/.test(message)) return t("git이 서버 안의 경로에서 하위 모듈을 받지 못하게 막았습니다. 하위 모듈 주소를 원격 주소로 바꾸거나 서버의 protocol.file.allow 설정을 확인하세요.");
  if (/^signing failed/i.test(message.trim())) return t("커밋에 서명하지 못했습니다. 암호를 묻는 키는 쓸 수 없으니 gpg-agent나 ssh-agent에 키를 올려 두거나 서명을 끄세요.");
  if (/Host key verification failed/.test(message)) return t("git이 원격 서버의 키를 확인하지 못했습니다. 저장소가 있는 컴퓨터의 터미널에서 git fetch를 한 번 실행해 키를 받아들인 뒤 다시 시도하세요.");
  if (/Permission denied \(publickey/.test(message)) return t("원격 저장소가 ssh 키를 받지 않았습니다. ssh 서버의 저장소라면 내 컴퓨터의 ~/.ssh/config에서 그 서버 항목에 ForwardAgent yes를 넣고, ssh-agent에 키를 올린 뒤 다시 연결하세요.");
  if (/could not read Username|Authentication failed/.test(message)) return t("서버에서 원격 저장소 인증에 실패했습니다. 서버의 git 인증 설정을 확인하세요.");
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

/** Words for a submodule's state (sidebar dot tooltip, file row tag). */
export function submoduleLabel(s: SubmoduleStatus): string {
  switch (s) {
    case "uninitialized":
      return t("초기화하지 않은 하위 모듈");
    case "clean":
      return t("기록된 커밋 그대로인 하위 모듈");
    case "modified":
      return t("안에서 바뀐 파일이 있는 하위 모듈");
    case "outOfDate":
      return t("기록된 커밋과 다른 커밋에 있는 하위 모듈");
  }
}
