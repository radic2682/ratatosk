import { useEffect, useState } from "react";
import { Copy, LayoutGrid, Minus, Plus, Square, X } from "lucide-react";
import { bridge, type UpdateInfo } from "../bridge";
import { t } from "../i18n";
import { Logo } from "../ui/Logo";
import { IconButton } from "../ui/primitives";
import type { ThemePref } from "../ui/theme";
import { AppMenu } from "./AppMenu";
import { openLaunchpad } from "./appEvents";
import "../launchpad/entry.css";
import { cx } from "../ui/util";
import { usePlatform } from "../ui/platform";
import type { Tab } from "./tabs";
import { repoName } from "../core/session";
import { viewTitle } from "../core/viewMode";

export function tabTitle(tab: Tab): { name: string; host?: string } {
  if (tab.view) return { name: viewTitle(tab.view) };
  if (tab.phase === "repo" && tab.info) return { name: tab.info.name, host: tab.demo ? undefined : tab.hostLabel };
  if (tab.restore && tab.target) return { name: tab.restorePath ? repoName(tab.restorePath) : tab.hostLabel ?? tab.target, host: tab.restorePath ? tab.hostLabel : undefined };
  if (tab.phase === "picker") return { name: t("저장소 고르기"), host: tab.hostLabel };
  if (tab.pendingRepo && (tab.conn === "connecting" || tab.conn === "uploading" || tab.conn === "ready")) return { name: repoName(tab.pendingRepo), host: tab.demo ? undefined : tab.hostLabel };
  if (tab.conn === "connecting" || tab.conn === "uploading") return { name: t("연결 중"), host: tab.hostLabel };
  return { name: t("새 연결") };
}

/** Minimize / maximize / close. Also used by the crash screen. */
export function WindowButtons() {
  // macOS draws its own traffic lights.
  const overlay = usePlatform().titleBar === "overlay";
  const [maximized, setMaximized] = useState(false);
  useEffect(() => (overlay ? undefined : bridge.onMaximizedChange(setMaximized)), [overlay]);
  if (overlay) return null;
  const sizeLabel = maximized ? t("이전 크기로") : t("최대화");
  return (
    <div className="wc" data-tauri-drag-region="false">
      <button type="button" aria-label={t("최소화")} data-tip={t("최소화")} data-tip-pos="below" onClick={() => void bridge.windowControl("minimize").catch(() => {})}>
        <Minus size={15} />
      </button>
      <button type="button" aria-label={sizeLabel} data-tip={sizeLabel} data-tip-pos="below" onClick={() => void bridge.windowControl("toggleMaximize").catch(() => {})}>
        {maximized ? <Copy size={12} /> : <Square size={12} />}
      </button>
      <button type="button" className="close" aria-label={t("닫기")} data-tip={t("닫기")} data-tip-pos="below" onClick={() => void bridge.windowControl("close").catch(() => {})}>
        <X size={16} />
      </button>
    </div>
  );
}

/** How long a new tab takes to slide into the strip (matches .tab.tab-in in styles.css). */
const TAB_IN_MS = 180;

export function TitleBar({
  tabs,
  active,
  brand,
  themePref,
  onTheme,
  onUpdate,
  onSelect,
  onClose,
  onAdd,
}: {
  tabs: Tab[];
  active: string;
  brand: boolean;
  themePref: ThemePref;
  onTheme: (p: ThemePref) => void;
  onUpdate: (info: UpdateInfo) => void;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  onAdd: () => void;
}) {
  return (
    <div className="titlebar" data-tauri-drag-region="deep">
      {brand && (
        <div className="tb-brand">
          <Logo size={18} />
          <b>Ratatosk</b>
        </div>
      )}
      <IconButton tip="Launchpad" onClick={openLaunchpad} className="tb-home" data-tauri-drag-region="false" data-tour="launchpad">
        <LayoutGrid size={15} />
      </IconButton>
      <div className="tabs" role="tablist">
        {tabs.map((tab) => {
          const { name, host } = tabTitle(tab);
          const stall = tab.conn === "ready" && !!tab.stalled;
          const dot = stall ? "stall" : tab.conn === "ready" ? "ok" : tab.conn === "connecting" || tab.conn === "uploading" ? "wait" : "off";
          const stateText = tab.demo
            ? t("예제 저장소, 서버 없음")
            : dot === "stall"
              ? t("서버가 응답하지 않습니다")
              : dot === "ok"
              ? t("연결됨")
              : dot === "wait"
                ? t("연결 중")
                : tab.restore
                  ? t("누르면 다시 연결합니다")
                  : tab.conn === "closed"
                    ? t("연결 끊김")
                    : t("연결 안 됨");
          // Every tab view draws its own title bar, so one mounting mid-slide continues the slide
          // (negative delay) instead of starting it again.
          const age = tab.born ? Date.now() - tab.born : Infinity;
          const entering = age < TAB_IN_MS;
          return (
            <div
              key={tab.id}
              role="tab"
              tabIndex={0}
              aria-selected={tab.id === active}
              className={cx("tab", tab.id === active && "on", entering && "tab-in")}
              style={entering ? { animationDelay: `-${Math.max(0, age)}ms` } : undefined}
              data-tauri-drag-region="false"
              onMouseDown={(e) => {
                if (e.button === 1) {
                  e.preventDefault();
                  onClose(tab.id);
                }
              }}
              onClick={() => onSelect(tab.id)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  onSelect(tab.id);
                }
              }}
              data-tip={`${name}${host ? ` · ${host}` : ""} · ${stateText}`}
              data-tip-pos="below"
            >
              <span className={cx("st", dot)} />
              <span className="tab-name">{name}</span>
              {tab.demo && <span className="tab-badge">{t("예제")}</span>}
              {tab.view && <span className="tab-badge">{t("읽기 전용")}</span>}
              {host && <span className="tab-host">{host}</span>}
              <button
                type="button"
                className="tab-x"
                aria-label={t("탭 닫기")}
                onClick={(e) => {
                  e.stopPropagation();
                  onClose(tab.id);
                }}
              >
                <X size={13} />
              </button>
            </div>
          );
        })}
        <IconButton tip={t("새 탭")} kbd="Ctrl T" onClick={onAdd} className="tab-plus" data-tauri-drag-region="false">
          <Plus size={16} />
        </IconButton>
      </div>
      <div className="drag-fill" />
      {brand && <AppMenu themePref={themePref} onTheme={onTheme} onUpdate={onUpdate} />}
      <WindowButtons />
    </div>
  );
}
