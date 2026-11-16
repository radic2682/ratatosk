// 설정 → 정보: version, update check, diagnostics, links and open-source notices.
import { useState } from "react";
import { ClipboardCopy, Download, ExternalLink } from "lucide-react";
import { bridge, toRpcError, type UpdateInfo } from "../bridge";
import { t } from "../i18n";
import { Logo } from "../ui/Logo";
import { notify } from "../ui/notify";
import { Button, ConfirmDialog, Spinner } from "../ui/primitives";
import { APP_VERSION, copyDiagnostics, openExternal, REPO_URL } from "./AppMenu";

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
  ["reqwest, rustls", "MIT / Apache-2.0 / ISC"],
  ["keyring", "MIT / Apache-2.0"],
];

/** Asks the update server; shows the update card when there is one. */
export function useUpdateCheck(onUpdate: (info: UpdateInfo) => void) {
  const [checking, setChecking] = useState(false);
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
    }
  };
  return { checking, check };
}

export function AboutBody({ onUpdate }: { onUpdate: (info: UpdateInfo) => void }) {
  const [confirm, setConfirm] = useState<string | null>(null);
  const { checking, check } = useUpdateCheck(onUpdate);
  return (
    <>
      <div className="about-head">
        <Logo size={48} />
        <div>
          <b>Ratatosk</b>
          <span>{t("버전 {v}", { v: APP_VERSION })}</span>
        </div>
      </div>
      <p className="dialog-text">{t("SSH 서버에 있는 저장소를 위한 Git 도구입니다. MIT 라이선스로 공개합니다.")}</p>
      <div className="about-actions">
        <Button onClick={() => void check()} disabled={checking}>
          {checking ? <Spinner size={13} /> : <Download size={13} />}
          {t("업데이트 확인")}
        </Button>
        <Button onClick={() => void copyDiagnostics()}>
          <ClipboardCopy size={13} />
          {t("진단 정보 복사")}
        </Button>
        <Button onClick={() => setConfirm(REPO_URL)}>
          <ExternalLink size={13} />
          {t("GitHub에서 보기")}
        </Button>
      </div>
      <h3 className="about-h">{t("함께 쓰는 오픈 소스")}</h3>
      <ul className="notices">
        {NOTICES.map(([name, lic]) => (
          <li key={name}>
            <span>{name}</span>
            <span className="dim">{lic}</span>
          </li>
        ))}
      </ul>
      <p className="field-hint">
        {t("전체 목록과 라이선스 원문은 THIRD_PARTY_NOTICES.md에 있습니다.")}{" "}
        <button type="button" className="link-btn inline" onClick={() => setConfirm(`${REPO_URL}/blob/main/THIRD_PARTY_NOTICES.md`)}>
          {t("전체 목록 보기")}
        </button>
      </p>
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
