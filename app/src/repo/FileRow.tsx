import type { ReactNode } from "react";
import type { FileChange } from "../protocol";
import { BADGE, kindLabel, submoduleLabel } from "../core/changes";
import { splitPath } from "../core/text";
import { t } from "../i18n";
import { cx } from "../ui/util";


export function FileRow({
  f,
  selected,
  flash,
  flashKey,
  onClick,
  onDoubleClick,
  onContextMenu,
  actions,
  pinned,
  marker,
}: {
  f: FileChange;
  selected: boolean;
  flash?: boolean;
  flashKey?: number;
  /** How the row was picked: Enter/Space moves focus into the diff, a click or ↑/↓ keeps it here. */
  onClick: (via: "pointer" | "key" | "arrow") => void;
  onDoubleClick?: () => void;
  onContextMenu?: (e: React.MouseEvent) => void;
  /** Shown on hover and focus. */
  actions?: ReactNode;
  /** The row's main action, always shown at its right end. */
  pinned?: ReactNode;
  /** A tag after the name (the early conflict warning). */
  marker?: ReactNode;
}) {
  const b = BADGE[f.kind];
  const { dir, name } = splitPath(f.path);
  return (
    <div
      // L9: alternate two identical animations so a repeat flash restarts without remounting (focus stays).
      className={cx("f", selected && "cur", flash && ((flashKey ?? 0) % 2 ? "flash" : "flash2"))}
      role="option"
      aria-selected={selected}
      tabIndex={0}
      // ↑/↓ picks the next row with el.click(), a click with no pointer (detail 0).
      onClick={(e) => onClick(e.detail === 0 ? "arrow" : "pointer")}
      onDoubleClick={onDoubleClick}
      onContextMenu={onContextMenu}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return;
        if (onContextMenu && (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))) {
          e.preventDefault();
          const r = e.currentTarget.getBoundingClientRect();
          onContextMenu({ clientX: r.left + 24, clientY: r.bottom, preventDefault: () => {}, currentTarget: e.currentTarget } as unknown as React.MouseEvent);
          return;
        }
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onClick("key");
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const sib = e.key === "ArrowDown" ? e.currentTarget.nextElementSibling : e.currentTarget.previousElementSibling;
          if (sib instanceof HTMLElement && sib.classList.contains("f")) {
            sib.focus();
            sib.click();
          }
        }
      }}
      data-tip={dir.length + name.length > 38 ? (f.oldPath ? `${f.oldPath} → ${f.path}` : f.path) : undefined}
    >
      <span className={cx("badge", b.cls)} aria-label={kindLabel(f.kind)} data-tip={kindLabel(f.kind)}>
        {b.letter}
      </span>
      <span className="fp">
        {f.oldPath && <span className="p">{splitPath(f.oldPath).name} → </span>}
        <span className="p">{dir}</span>
        <span className="n">{name}</span>
      </span>
      {f.submodule && (
        <span className={cx("ftag", "sm-" + f.submodule)} data-tip={submoduleLabel(f.submodule)}>
          {t("하위 모듈")}
        </span>
      )}
      {f.lfs && (
        <span className="ftag" data-tip={t("Git LFS로 관리하는 파일입니다")}>
          LFS
        </span>
      )}
      {marker}
      <span className="pm mono">
        {f.added === null ? (
          <span className="bin">{t("바이너리")}</span>
        ) : (
          <>
            {f.added > 0 && <span className="plus">+{f.added}</span>}
            {(f.removed ?? 0) > 0 && <span className="minus">-{f.removed}</span>}
          </>
        )}
      </span>
      {actions && (
        <span className="f-acts" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
          {actions}
        </span>
      )}
      {pinned && (
        <span className="f-pin" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
          {pinned}
        </span>
      )}
    </div>
  );
}
