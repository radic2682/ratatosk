// A tab brought back from the last session. It stays offline until clicked, so opening the app
// never starts ssh connections (or password prompts) the user didn't ask for.
import { FolderGit2, PlugZap, Server } from "lucide-react";
import { repoName } from "../core/session";
import { t } from "../i18n";
import { Button } from "../ui/primitives";
import type { Tab } from "./tabs";

export function RestoreScreen({ tab, onConnect, onForget }: { tab: Tab; onConnect: () => void; onForget: () => void }) {
  const host = tab.hostLabel ?? tab.target ?? "";
  return (
    <div className="pane connect-pane">
      <button type="button" className="restore" onClick={onConnect} data-autofocus>
        <span className="restore-ic">{tab.restorePath ? <FolderGit2 size={22} /> : <Server size={22} />}</span>
        <b className="restore-name">{tab.restorePath ? repoName(tab.restorePath) : host}</b>
        {tab.restorePath && <span className="restore-where mono">{`${host} · ${tab.restorePath}`}</span>}
        <span className="restore-cta">
          <PlugZap size={14} />
          {t("다시 연결하려면 누르세요")}
        </span>
      </button>
      <div className="restore-foot">
        <Button variant="ghost" onClick={onForget}>
          {t("다른 서버에 연결")}
        </Button>
      </div>
    </div>
  );
}
