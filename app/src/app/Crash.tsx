import { Component, type ReactNode } from "react";
import { RotateCw } from "lucide-react";
import { disconnectAll } from "../bridge";
import { t } from "../i18n";
import { Logo } from "../ui/Logo";
import { Button, Details } from "../ui/primitives";
import { copyDiagnostics } from "./AppMenu";
import { WindowButtons } from "./TitleBar";

/** Last line of defence: the window stays movable and closable even if the UI throws. */
export class CrashGuard extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="crash">
        <div className="titlebar" data-tauri-drag-region="deep">
          <div className="tb-brand">
            <Logo size={18} />
            <b>Ratatosk</b>
          </div>
          <div className="drag-fill" />
          <WindowButtons />
        </div>
        <div className="panes">
          <div className="pane">
            <div className="empty-state">
              <b>{t("화면을 그리다 문제가 생겼습니다.")}</b>
              <span className="dim">{t("다시 열면 대부분 해결됩니다. 계속되면 아래 내용을 알려 주세요.")}</span>
              <Details text={`${error.message}\n\n${error.stack ?? ""}`} />
              <button type="button" className="link-btn" onClick={() => copyDiagnostics(`${error.message}
${error.stack ?? ""}`)}>
                {t("진단 정보 복사")}
              </button>
              <Button variant="primary" onClick={() => void disconnectAll().finally(() => location.reload())}>
                <RotateCw size={13} />
                {t("다시 열기")}
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  }
}
