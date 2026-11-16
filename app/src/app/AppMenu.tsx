import { useCallback, useRef, useState } from "react";
import { BookOpen, Check, Compass, Settings, SlidersHorizontal } from "lucide-react";
import pkg from "../../package.json";
import { bridge, toRpcError, type UpdateInfo } from "../bridge";
import { isDemo } from "../demo";
import { maskUrlsInText } from "../core/text";
import { setZoom, useZoom, ZOOMS, zoomLabel } from "../ui/zoom";
import { t } from "../i18n";
import { notify } from "../ui/notify";
import { IconButton, useDismiss } from "../ui/primitives";
import type { ThemePref } from "../ui/theme";
import { cx } from "../ui/util";
import { openDemo, openSettings, startTour } from "./appEvents";

export const APP_VERSION: string = pkg.version;
export const REPO_URL = "https://github.com/radic2682/ratatosk";

export async function openExternal(url: string) {
  if (bridge.kind === "tauri") {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url);
  } else {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

export async function copyDiagnostics(extra?: string) {
  try {
    const text = await bridge.diagnostics();
    await navigator.clipboard.writeText(maskUrlsInText(extra ? `${text}\n\n${extra}` : text));
    notify(t("진단 정보를 복사했습니다"));
  } catch (e) {
    notify(t("진단 정보를 복사하지 못했습니다"), "error");
    console.warn(toRpcError(e).message);
  }
}

function Radio({ on, label, onPick }: { on: boolean; label: string; onPick: () => void }) {
  return (
    <button type="button" role="menuitemradio" aria-checked={on} className={cx("menu-i", on && "on")} onClick={onPick}>
      <span className="menu-t">{label}</span>
      {on && <Check size={13} className="menu-check" />}
    </button>
  );
}

/**
 * Quick menu under the gear: theme, zoom, the example repo, the tour and the way into 설정.
 * Everything else (language, photos, auto-fetch, session restore, about) lives in 설정.
 */
export function AppMenu({
  themePref,
  onTheme,
  up = false,
}: {
  themePref: ThemePref;
  onTheme: (p: ThemePref) => void;
  /** Kept for callers; the update check moved to 설정 → 정보. */
  onUpdate?: (info: UpdateInfo) => void;
  up?: boolean;
}) {
  const [open, setOpen] = useState(() => isDemo("menu"));
  const ref = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, ref, close);
  const zoom = useZoom();
  const pick = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };

  return (
    <div className="appmenu" ref={ref} data-tauri-drag-region="false">
      <IconButton tip={t("설정과 정보")} active={open} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} data-tour="app-menu">
        <Settings size={15} />
      </IconButton>
      {open && (
        <div className={cx("menu", "app-menu", up && "up")} role="menu">
          <div className="menu-h">{t("테마")}</div>
          <Radio on={themePref === "system"} label={t("시스템 설정")} onPick={() => onTheme("system")} />
          <Radio on={themePref === "light"} label={t("밝게")} onPick={() => onTheme("light")} />
          <Radio on={themePref === "dark"} label={t("어둡게")} onPick={() => onTheme("dark")} />
          <div className="menu-h">{t("화면 크기")}</div>
          <div className="menu-row" role="group" aria-label={t("화면 크기")}>
            {ZOOMS.map((z) => (
              <button key={z} type="button" role="menuitemradio" aria-checked={z === zoom} className={cx("menu-chip", z === zoom && "on")} onClick={() => setZoom(z)}>
                {zoomLabel(z)}
              </button>
            ))}
          </div>
          <div className="menu-sep" />
          <button type="button" role="menuitem" className="menu-i" onClick={pick(openDemo)}>
            <BookOpen size={13} className="menu-ic" />
            <span className="menu-t">{t("예제 저장소로 둘러보기")}</span>
          </button>
          <button type="button" role="menuitem" className="menu-i" onClick={pick(startTour)}>
            <Compass size={13} className="menu-ic" />
            <span className="menu-t">{t("화면 안내 다시 보기")}</span>
          </button>
          <div className="menu-sep" />
          <button type="button" role="menuitem" className="menu-i" onClick={pick(() => openSettings())}>
            <SlidersHorizontal size={13} className="menu-ic" />
            <span className="menu-t">{t("설정…")}</span>
            <kbd className="menu-kbd">Ctrl ,</kbd>
          </button>
        </div>
      )}
    </div>
  );
}
