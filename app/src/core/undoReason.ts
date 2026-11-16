// The server explains a refused undo/redo in plain English (crates/server/src/undo.rs, `check`).
// The toolbar and palette show it to people, so it is put into the UI language here. Anything
// unknown falls back to a general sentence rather than leaking English into the Korean UI.
import { t } from "../i18n";

type Rule = [RegExp, (m: RegExpMatchArray) => string];

const what = (kind: string, name: string) => (kind === "tag" ? t("태그 {name}", { name }) : t("브랜치 {name}", { name }));

const RULES: Rule[] = [
  [/^HEAD moved since then\b.*undoing would lose that work/i, () => t("그 뒤로 HEAD가 옮겨졌습니다. 되돌리면 그 사이 작업을 잃습니다.")],
  [/^HEAD moved since then\b/i, () => t("그 뒤로 HEAD가 옮겨졌습니다.")],
  [/^the work tree has changes/i, () => t("작업 폴더에 바뀐 파일이 있습니다. 먼저 커밋하거나 Stash하거나 버리세요.")],
  [/^cannot switch back to a branch with no commits/i, () => t("커밋이 없는 브랜치로는 돌아갈 수 없습니다.")],
  [/^(branch|tag) (.+) exists again$/i, (m) => t("{what:이} 다시 생겼습니다.", { what: what(m[1], m[2]) })],
  [/^a branch (.+) exists again$/i, (m) => t("{what:이} 다시 생겼습니다.", { what: what("branch", m[1]) })],
  [/^(branch|tag) (.+) is gone$/i, (m) => t("{what:이} 없어졌습니다.", { what: what(m[1], m[2]) })],
  [/^(branch|tag) (.+) moved since then$/i, (m) => t("그 뒤로 {what:이} 옮겨졌습니다.", { what: what(m[1], m[2]) })],
  [/^branch (.+) moved or is gone$/i, (m) => t("{what:이} 옮겨졌거나 없어졌습니다.", { what: what("branch", m[1]) })],
  [/^commit (\S+) is no longer in the repository/i, (m) => t("커밋 {sha:이} 저장소에 더 이상 없습니다.", { sha: m[1] })],
  [/^(.+) is checked out$/i, (m) => t("{what:이} 지금 체크아웃되어 있습니다.", { what: what("branch", m[1]) })],
  [/^that stash is already back/i, () => t("그 Stash는 이미 돌아와 있습니다.")],
  [/^the dropped stash is no longer in the repository/i, () => t("지운 Stash가 저장소에 더 이상 없습니다.")],
  [/^that stash is gone/i, () => t("그 Stash가 없어졌습니다.")],
  [/^a (.+) is in progress/i, () => t("진행 중인 작업이 있습니다. 먼저 마치거나 중단하세요.")],
];

export function undoReason(raw: string): string {
  const text = raw.trim();
  for (const [re, make] of RULES) {
    const m = text.match(re);
    if (m) return make(m);
  }
  return t("그 뒤로 저장소가 바뀌었습니다.");
}
