// The marker of a read-only tab ("그래프로 열기"): the forge repository it shows, with Clone and 웹에서 열기.
import { BookMarked, Download, ExternalLink } from "lucide-react";
import { t } from "../i18n";
import type { TabView } from "../core/viewMode";
import { Button } from "../ui/primitives";

export function ViewBar({ view, onClone, onWeb }: { view: TabView; onClone: () => void; onWeb: (url: string) => void }) {
  const url = view.repo.webUrl;
  return (
    <div className="view-bar" role="region" aria-label={t("읽기 전용")}>
      <span className="chip">{t("읽기 전용")}</span>
      <BookMarked size={14} aria-hidden="true" />
      <span className="view-name mono" data-tip={view.repo.fullName}>
        {view.repo.fullName}
      </span>
      <span className="flex1" />
      {url && (
        <Button className="xs" onClick={() => onWeb(url)}>
          <ExternalLink size={12} />
          {t("웹에서 열기")}
        </Button>
      )}
      <Button className="xs" onClick={onClone}>
        <Download size={12} />
        Clone
      </Button>
    </div>
  );
}
