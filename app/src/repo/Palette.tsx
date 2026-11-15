// Command palette (Ctrl+P / Ctrl+Shift+P), the shortcut list (Ctrl+/), and the
// banner for a merge/rebase/cherry-pick/revert in progress.
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Command, GitMerge, Keyboard } from "lucide-react";
import { operationName } from "../core/commit";
import { t } from "../i18n";
import { Button, Modal } from "../ui/primitives";
import { cx } from "../ui/util";

export interface Action {
  id: string;
  label: string;
  group: string;
  kbd?: string;
  disabled?: boolean;
  run: () => void;
}

/** Every word of the query must appear (case-insensitive) in label or group. */
export function matchAction(a: Action, q: string): boolean {
  const hay = `${a.label} ${a.group}`.toLowerCase();
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w));
}

export function CommandPalette({ actions, onClose }: { actions: Action[]; onClose: () => void }) {
  const [q, setQ] = useState("");
  const [cur, setCur] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const shown = useMemo(() => actions.filter((a) => matchAction(a, q)), [actions, q]);
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    inputRef.current?.focus();
    return () => {
      if (prev?.isConnected) prev.focus();
    };
  }, []);
  useEffect(() => setCur(0), [q]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-i="${cur}"]`)?.scrollIntoView({ block: "nearest" });
  }, [cur]);
  const run = (a: Action | undefined) => {
    if (!a || a.disabled) return;
    onClose();
    a.run();
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown") setCur((c) => Math.min(shown.length - 1, c + 1));
    else if (e.key === "ArrowUp") setCur((c) => Math.max(0, c - 1));
    else if (e.key === "Enter") run(shown[cur]);
    else if (e.key === "Escape") onClose();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  let lastGroup = "";
  return createPortal(
    <div className="scrim palette-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette" role="dialog" aria-modal="true" aria-label={t("명령")}>
        <div className="palette-in">
          <Command size={15} />
          <input ref={inputRef} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={onKey} placeholder={t("명령 찾기")} aria-label={t("명령 찾기")} spellCheck={false} />
          <kbd>Esc</kbd>
        </div>
        <div className="palette-list" ref={listRef} role="listbox">
          {shown.length === 0 && <div className="menu-empty">{t("맞는 명령이 없습니다")}</div>}
          {shown.map((a, i) => {
            const head = a.group !== lastGroup ? (lastGroup = a.group) : null;
            return (
              <div key={a.id}>
                {head && !q && <div className="menu-h">{head}</div>}
                <button
                  type="button"
                  data-i={i}
                  role="option"
                  aria-selected={i === cur}
                  className={cx("menu-i", i === cur && "cur")}
                  disabled={a.disabled}
                  onMouseEnter={() => setCur(i)}
                  onClick={() => run(a)}
                >
                  <span className="menu-t">{a.label}</span>
                  {q && <span className="palette-group">{a.group}</span>}
                  {a.kbd && <kbd className="menu-kbd">{a.kbd}</kbd>}
                </button>
              </div>
            );
          })}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** Keyboard shortcuts; docs/shortcuts.md mirrors this list. */
export const SHORTCUTS: { keys: string; what: string }[] = [
  { keys: "Ctrl P / Ctrl Shift P", what: "명령 찾기" }, // i18n-ignore
  { keys: "Ctrl K / Ctrl F", what: "커밋 검색" }, // i18n-ignore
  { keys: "Ctrl /", what: "단축키 보기" }, // i18n-ignore
  { keys: "Ctrl T", what: "새 탭" }, // i18n-ignore
  { keys: "Ctrl W", what: "탭 닫기" }, // i18n-ignore
  { keys: "Ctrl Tab / Ctrl Shift Tab", what: "다음/이전 탭" }, // i18n-ignore
  { keys: "↑ ↓ PgUp PgDn Home End", what: "그래프에서 커밋 고르기" }, // i18n-ignore
  { keys: "Shift F10 / 메뉴 키", what: "고른 항목의 메뉴 열기" }, // i18n-ignore
  { keys: "Esc", what: "창·메뉴 닫기, 커밋 고르기 풀기" }, // i18n-ignore
  { keys: "Ctrl Enter", what: "커밋" }, // i18n-ignore
  { keys: "Enter / Space", what: "파일 고르기, 메뉴 실행" }, // i18n-ignore
  { keys: "Shift 클릭", what: "바뀐 내용에서 줄 여러 개 고르기" }, // i18n-ignore
];

/** Key names that are words, not key caps. */
const TRANSLATED_KEYS = new Set(["메뉴 키", "Shift 클릭"]); // i18n-ignore

export function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  return (
    <Modal
      title={t("단축키")}
      icon={<Keyboard size={18} className="accent-ic" />}
      onClose={onClose}
      width={480}
      footer={
        <Button variant="primary" data-autofocus onClick={onClose}>
          {t("확인")}
        </Button>
      }
    >
      <table className="keys">
        <tbody>
          {SHORTCUTS.map((s) => (
            <tr key={s.keys}>
              <td>
                {s.keys.split(" / ").map((k, i) => (
                  <span key={k}>
                    {i > 0 && " "}
                    <kbd>{TRANSLATED_KEYS.has(k) ? t(k) : k}</kbd>
                  </span>
                ))}
              </td>
              <td>{t(s.what)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Modal>
  );
}

export function OpBanner({
  operation,
  conflicts,
  busy,
  onAction,
}: {
  operation: string;
  conflicts: number;
  busy: boolean;
  onAction: (a: "continue" | "skip" | "abort") => void;
}) {
  const canSkip = operation !== "merge";
  return (
    <div className="op-bar" role="status">
      <GitMerge size={15} />
      <b>{t("{op} 중", { op: operationName(operation) })}</b>
      <span className="op-bar-d">{conflicts ? t("충돌 파일 {n}개. 고친 뒤 스테이징하거나 우리 것/상대 것을 고르세요.", { n: conflicts }) : t("충돌을 모두 풀었습니다. 계속하면 끝납니다.")}</span>
      <span className="flex1" />
      <Button variant="primary" className="xs" disabled={busy || conflicts > 0} tip={conflicts ? t("충돌을 먼저 푸세요") : undefined} onClick={() => onAction("continue")}>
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

