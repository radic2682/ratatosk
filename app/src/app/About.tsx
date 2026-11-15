// "Strata 정보": version, links and open-source notices (lazy chunk).
import { useState } from "react";
import { ExternalLink } from "lucide-react";
import { t } from "../i18n";
import { Logo } from "../ui/Logo";
import { notify } from "../ui/notify";
import { Button, ConfirmDialog, Modal } from "../ui/primitives";
import { APP_VERSION, openExternal, REPO_URL } from "./AppMenu";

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
