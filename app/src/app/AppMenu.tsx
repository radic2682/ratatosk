import { useCallback, useRef, useState } from "react";
import { Check, ClipboardCopy, Download, ExternalLink, Info, Settings } from "lucide-react";
import pkg from "../../package.json";
import { bridge, toRpcError, type UpdateInfo } from "../bridge";
import { AUTO_FETCH_KEY, readJson, writeJson } from "../core/storage";
import { isDemo } from "../demo";
import { getAvatarPref, setAvatarPref, type AvatarPref } from "../ui/avatars";
import { getLangPref, setLangPref, t, type LangPref } from "../i18n";
import { Logo } from "../ui/Logo";
import { notify } from "../ui/notify";
import { Button, ConfirmDialog, IconButton, Modal, Spinner, useDismiss } from "../ui/primitives";
import type { ThemePref } from "../ui/theme";
import { cx } from "../ui/util";

export const APP_VERSION: string = pkg.version;
export const REPO_URL = "https://github.com/radic2682/strata";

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
    await navigator.clipboard.writeText(extra ? `${text}\n\n${extra}` : text);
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

export function AppMenu({
  themePref,
  onTheme,
  onUpdate,
  up = false,
}: {
  themePref: ThemePref;
  onTheme: (p: ThemePref) => void;
  onUpdate: (info: UpdateInfo) => void;
  up?: boolean;
}) {
  const [open, setOpen] = useState(() => isDemo("menu"));
  const [checking, setChecking] = useState(false);
  const [about, setAbout] = useState(() => isDemo("about"));
  const ref = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, ref, close);
  const lang = getLangPref();
  const [autoMin, setAutoMin] = useState(() => readJson<number>(AUTO_FETCH_KEY, 0));
  const [avatarPref, setAvatarPrefState] = useState<AvatarPref>(getAvatarPref);
  const pickAvatar = (p: AvatarPref) => {
    setAvatarPrefState(p);
    setAvatarPref(p);
  };
  const pickAuto = (m: number) => {
    setAutoMin(m);
    writeJson(AUTO_FETCH_KEY, m);
    window.dispatchEvent(new Event("strata-settings"));
  };

  const check = async () => {
    setChecking(true);
    try {
      const info = await bridge.checkUpdate();
      if (info.available) onUpdate(info);
      else notify(t("최신 버전입니다"));
    } catch (e) {
      notify(t("업데이트를 확인하지 못했습니다"), "error");
      console.warn(toRpcError(e).message);
    } finally {
      setChecking(false);
      setOpen(false);
    }
  };

  return (
    <div className="appmenu" ref={ref} data-tauri-drag-region="false">
      <IconButton tip={t("설정과 정보")} active={open} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Settings size={15} />
      </IconButton>
      {open && (
        <div className={cx("menu", "app-menu", up && "up")} role="menu">
          <div className="menu-h">{t("테마")}</div>
          <Radio on={themePref === "system"} label={t("시스템 설정")} onPick={() => onTheme("system")} />
          <Radio on={themePref === "light"} label={t("밝게")} onPick={() => onTheme("light")} />
          <Radio on={themePref === "dark"} label={t("어둡게")} onPick={() => onTheme("dark")} />
          <div className="menu-h">{t("언어")}</div>
          {(["system", "ko", "en"] as LangPref[]).map((l) => (
            <Radio
              key={l}
              on={lang === l}
              label={l === "system" ? t("시스템 설정") : l === "ko" ? "한국어" /* i18n-ignore */ : "English"}
              onPick={() => {
                setLangPref(l);
                void bridge.setLanguage(l === "system" ? null : l).catch(() => {});
              }}
            />
          ))}
          <div className="menu-h">{t("프로필 사진")}</div>
          <Radio on={avatarPref === "off"} label={t("끄기")} onPick={() => pickAvatar("off")} />
          <Radio on={avatarPref === "gravatar"} label="Gravatar" onPick={() => pickAvatar("gravatar")} />
          <div className="menu-h">{t("자동 Fetch")}</div>
          {[0, 5, 15, 30].map((m) => (
            <Radio key={m} on={autoMin === m} label={m ? t("{n}분마다", { n: m }) : t("끄기")} onPick={() => pickAuto(m)} />
          ))}
          <div className="menu-sep" />
          <button type="button" role="menuitem" className="menu-i" onClick={check} disabled={checking}>
            {checking ? <Spinner size={13} /> : <Download size={13} className="menu-ic" />}
            <span className="menu-t">{t("업데이트 확인")}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="menu-i"
            onClick={() => {
              setOpen(false);
              void copyDiagnostics();
            }}
          >
            <ClipboardCopy size={13} className="menu-ic" />
            <span className="menu-t">{t("진단 정보 복사")}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="menu-i"
            onClick={() => {
              setOpen(false);
              setAbout(true);
            }}
          >
            <Info size={13} className="menu-ic" />
            <span className="menu-t">{t("Strata 정보")}</span>
          </button>
        </div>
      )}
      {about && <AboutDialog onClose={() => setAbout(false)} />}
    </div>
  );
}

const NOTICES: [string, string][] = [
  ["Tauri", "MIT / Apache-2.0"],
  ["React", "MIT"],
  ["Lucide icons", "ISC"],
  ["Pretendard", "SIL OFL 1.1"],
  ["gitoxide (gix)", "MIT / Apache-2.0"],
  ["serde, serde_json", "MIT / Apache-2.0"],
  ["notify", "CC0-1.0 / Artistic-2.0"],
  ["highlight.js", "BSD-3-Clause"],
  ["lowlight", "MIT"],
];

export function AboutDialog({ onClose }: { onClose: () => void }) {
  const [confirm, setConfirm] = useState<string | null>(null);
  return (
    <>
      <Modal
        title={t("Strata 정보")}
        onClose={onClose}
        width={440}
        footer={
          <Button variant="primary" data-autofocus onClick={onClose}>
            {t("확인")}
          </Button>
        }
      >
        <div className="about-head">
          <Logo size={48} />
          <div>
            <b>Strata</b>
            <span>{t("버전 {v}", { v: APP_VERSION })}</span>
          </div>
        </div>
        <p className="dialog-text">{t("SSH 서버에 있는 저장소를 위한 Git 도구입니다. MIT 라이선스로 공개합니다.")}</p>
        <button type="button" className="link-btn" onClick={() => setConfirm(REPO_URL)}>
          <ExternalLink size={13} />
          {t("GitHub에서 보기")}
        </button>
        <h3 className="about-h">{t("함께 쓰는 오픈 소스")}</h3>
        <ul className="notices">
          {NOTICES.map(([name, lic]) => (
            <li key={name}>
              <span>{name}</span>
              <span className="dim">{lic}</span>
            </li>
          ))}
        </ul>
        <p className="field-hint">{t("전체 목록과 라이선스 원문은 THIRD_PARTY_NOTICES.md에 있습니다.")}</p>
        <button type="button" className="link-btn" onClick={() => setConfirm(`${REPO_URL}/blob/main/THIRD_PARTY_NOTICES.md`)}>
          <ExternalLink size={13} />
          {t("전체 목록 보기")}
        </button>
      </Modal>
      {confirm && (
        <ConfirmDialog
          title={t("브라우저에서 열기")}
          message={t("기본 브라우저로 {url:을} 엽니다.", { url: confirm })}
          confirmLabel={t("열기")}
          onConfirm={() => void openExternal(confirm).catch(() => notify(t("브라우저를 열지 못했습니다"), "error"))}
          onClose={() => setConfirm(null)}
        />
      )}
    </>
  );
}
