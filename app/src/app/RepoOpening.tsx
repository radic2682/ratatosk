// A tab that opens a repo from another repo (submodule, worktree, launchpad) shows the repo
// screen's frame right away: sidebar, title bar and panes sit where RepoView will put them, so
// the switch is calm and the tab strip never moves. RepoView takes over once the repo is open.
import { useEffect, useState, type ReactNode } from "react";
import { FolderGit2, UploadCloud } from "lucide-react";
import { repoName } from "../core/session";
import { savedPaneWidths } from "../core/layout";
import { t } from "../i18n";
import { Logo } from "../ui/Logo";
import { Button, Spinner } from "../ui/primitives";
import type { Tab } from "./tabs";

export function RepoOpening({ tab, titlebar, onCancel }: { tab: Tab; titlebar: ReactNode; onCancel: () => void }) {
  const [mainW, setMainW] = useState(() => window.innerWidth);
  useEffect(() => {
    const on = () => setMainW(window.innerWidth);
    window.addEventListener("resize", on);
    return () => window.removeEventListener("resize", on);
  }, []);
  const { side, panel } = savedPaneWidths(mainW);
  const path = tab.pendingRepo ?? "";
  const uploading = tab.conn === "uploading";
  return (
    <div className="main repo-opening" style={{ ["--side-w" as string]: `${side}px`, ["--panel-w" as string]: `${panel}px` }}>
      <aside className="side">
        <div className="side-top" data-tauri-drag-region="deep">
          <Logo size={20} />
          <b>Ratatosk</b>
        </div>
        <div className="side-scroll" aria-hidden="true">
          <div className="side-skel">
            {[60, 110, 90, 130, 70].map((w, i) => (
              <div key={i} className="row-s skel">
                <span className="sk" style={{ width: w }} />
              </div>
            ))}
          </div>
        </div>
        <div className="side-foot">
          <span className="side-host">
            <span className="st wait" />
            <span className="ellipsis">{tab.hostLabel ?? tab.target ?? ""}</span>
          </span>
        </div>
      </aside>
      <div className="work">
        {titlebar}
        <div className="panes">
          <div className="pane graph-pane">
            <div className="opening" role="status">
              <span className="opening-ic">{uploading ? <UploadCloud size={18} /> : <FolderGit2 size={18} />}</span>
              <b className="opening-name">{repoName(path)}</b>
              <span className="opening-path mono selectable">{path}</span>
              <span className="opening-state">
                <Spinner size={13} />
                {uploading ? t("서버에 ratatosk를 올리는 중") : t("저장소 여는 중")}
              </span>
              <Button variant="ghost" onClick={onCancel}>
                {t("취소")}
              </Button>
            </div>
          </div>
          <div className="pane panel" aria-hidden="true">
            <div className="ptabs">
              <span className="ptab on">{t("작업 중인 변경")}</span>
              <span className="ptab">{t("커밋 정보")}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
