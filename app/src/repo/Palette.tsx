// Command palette (Ctrl+P / Ctrl+Shift+P) and the shortcut list (Ctrl+/). Loaded on demand.
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Keyboard, Search } from "lucide-react";
import { t } from "../i18n";
import { Button, Modal } from "../ui/primitives";
import { cx } from "../ui/util";
import { cmdHistory, parseCmdLine, rememberCmd } from "../core/cmdLine";

export interface Action {
  id: string;
  label: string;
  group: string;
  kbd?: string;
  disabled?: boolean;
  /** Tooltip, e.g. why it is disabled. */
  tip?: string;
  /** The label is a command line: show all of it, spaces kept. */
  code?: boolean;
  run: () => void;
}

/** Where a typed command goes: the repo tab's terminal. */
export interface Shell {
  /** Why commands cannot run here. */
  blocked?: string;
  run: (line: string) => void;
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

export function CommandPalette({ actions, shell, onClose }: { actions: Action[]; shell?: Shell; onClose: () => void }) {
  const [q, setQ] = useState("");
  const [cur, setCur] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const line = shell ? parseCmdLine(q) : null;
  const history = useMemo(cmdHistory, []);
  // A typed command: "run it" first, then recent commands that start the same way.
  const commandItems = (): Action[] => {
    const item = (id: string, group: string, label: string, cmd: string): Action => ({
      id,
      group,
      label,
      code: true,
      disabled: !!shell!.blocked,
      tip: shell!.blocked,
      run: () => {
        rememberCmd(cmd);
        shell!.run(cmd);
      },
    });
    const { cmd, prefix } = line!;
    const recent = history.filter((h) => h.startsWith(prefix) && h !== cmd).map((h) => item(`hist:${h}`, t("최근 명령"), h, h));
    return cmd ? [item("cmd:run", t("터미널"), t("실행: {cmd}", { cmd }), cmd), ...recent] : recent;
  };
  const shown = line ? commandItems() : actions.filter((a) => matchAction(a, q));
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
          <Search size={15} />
          <input ref={inputRef} value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={onKey} placeholder={t("명령 찾기")} aria-label={t("명령 찾기")} spellCheck={false} />
          <kbd>Esc</kbd>
        </div>
        <div className="palette-list" ref={listRef} role="listbox">
          {shown.length === 0 && <div className="menu-empty">{line ? (shell!.blocked ?? t("실행할 명령을 이어서 입력하세요")) : t("맞는 명령이 없습니다")}</div>}
          {shown.map((a, i) => {
            const head = a.group !== lastGroup ? (lastGroup = a.group) : null;
            return (
              <div key={a.id}>
                {head && (line ? a.id !== "cmd:run" : !q) && <div className="menu-h">{head}</div>}
                <button
                  type="button"
                  data-i={i}
                  role="option"
                  aria-selected={i === cur}
                  className={cx("menu-i", i === cur && "cur")}
                  disabled={a.disabled}
                  data-tip={a.tip}
                  onMouseEnter={() => setCur(i)}
                  onClick={() => run(a)}
                >
                  <span className={cx("menu-t", a.code && "palette-cmd")}>{a.label}</span>
                  {line ? a.id === "cmd:run" && <span className="palette-group">{a.tip ?? a.group}</span> : q && <span className="palette-group">{a.group}</span>}
                  {a.kbd && <kbd className="menu-kbd">{a.kbd}</kbd>}
                </button>
              </div>
            );
          })}
        </div>
        {!q && shell && !shell.blocked && <div className="palette-hint">{t("git 명령을 바로 칠 수도 있습니다")}</div>}
      </div>
    </div>,
    document.body,
  );
}

/** Keyboard shortcuts; docs/shortcuts.md mirrors this list. */
export const SHORTCUTS: { keys: string; what: string }[] = [
  { keys: "Ctrl P / Ctrl Shift P", what: "명령 찾기, git 명령 실행" }, // i18n-ignore
  { keys: "Ctrl K / Ctrl F", what: "커밋 검색" }, // i18n-ignore
  { keys: "Ctrl /", what: "단축키 보기" }, // i18n-ignore
  { keys: "Ctrl `", what: "터미널 열고 닫기" }, // i18n-ignore
  { keys: "Ctrl ,", what: "설정 열기" }, // i18n-ignore
  { keys: "Ctrl Z", what: "마지막 작업 되돌리기" }, // i18n-ignore
  { keys: "Ctrl Shift Z / Ctrl Y", what: "되돌린 작업 다시 실행" }, // i18n-ignore
  { keys: "Ctrl = / Ctrl - / Ctrl 0", what: "화면 크게, 작게, 100%" }, // i18n-ignore
  { keys: "Ctrl 휠", what: "그래프만 크게, 작게" }, // i18n-ignore
  { keys: "Ctrl T", what: "새 탭" }, // i18n-ignore
  { keys: "Ctrl W", what: "탭 닫기" }, // i18n-ignore
  { keys: "Ctrl Tab / Ctrl Shift Tab", what: "다음/이전 탭" }, // i18n-ignore
  { keys: "↑ ↓ PgUp PgDn Home End", what: "그래프에서 커밋 고르기" }, // i18n-ignore
  { keys: "Shift F10 / 메뉴 키", what: "고른 항목의 메뉴 열기" }, // i18n-ignore
  { keys: "Esc", what: "창·메뉴 닫기, 커밋 고르기 풀기" }, // i18n-ignore
  { keys: "Ctrl Enter", what: "커밋" }, // i18n-ignore
  { keys: "Enter / Space", what: "파일 고르기, 메뉴 실행" }, // i18n-ignore
  { keys: "Shift 클릭", what: "바뀐 내용에서 줄 여러 개 고르기" }, // i18n-ignore
  { keys: "Alt ↑ / Alt ↓", what: "커밋 정리 창에서 순서 바꾸기" }, // i18n-ignore
];

/** Key names that are words, not key caps. */
const TRANSLATED_KEYS = new Set(["메뉴 키", "Shift 클릭", "Ctrl 휠"]); // i18n-ignore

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
