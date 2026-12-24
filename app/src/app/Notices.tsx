import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { CircleAlert, Download, Info, X } from "lucide-react";
import { bridge, toRpcError, type UpdateInfo } from "../bridge";
import { t } from "../i18n";
import { notify, onNotify, type Notice } from "../ui/notify";
import { Button, Details } from "../ui/primitives";
import { cx } from "../ui/util";

/**
 * Short app-wide notices. With a repository tab in front they join its toast stack (bottom right of
 * the graph pane), so the two never overlap; elsewhere they sit at the bottom centre of the window.
 */
export function GlobalNotices() {
  const [items, setItems] = useState<Notice[]>([]);
  useEffect(
    () =>
      onNotify((n) => {
        setItems((xs) => [...xs.slice(-2), n]);
        window.setTimeout(() => setItems((xs) => xs.filter((x) => x.id !== n.id)), 3200);
      }),
    [],
  );
  if (!items.length) return null;
  const list = items.map((n) => (
    <div key={n.id} className={cx("toast", n.kind)}>
      {n.kind === "error" ? <CircleAlert size={14} /> : <Info size={14} />}
      <div className="toast-main">
        <span>{n.text}</span>
      </div>
    </div>
  ));
  const stack = document.querySelector(".tabview:not([hidden]) .toasts > .gslot");
  if (stack) return createPortal(list, stack);
  return (
    <div className="gnotices" aria-live="polite">
      {list}
    </div>
  );
}

/** "새 버전이 있습니다" card with install progress. */
export function UpdateNotice({ info, onDismiss }: { info: UpdateInfo; onDismiss: () => void }) {
  const [phase, setPhase] = useState<"idle" | "installing" | "error">("idle");
  const [progress, setProgress] = useState<{ downloaded: number; total?: number | null } | null>(null);
  const [error, setError] = useState("");

  useEffect(() => bridge.onUpdateProgress(setProgress), []);

  const install = async () => {
    setPhase("installing");
    try {
      await bridge.installUpdate();
      // Resolving without a restart means there was nothing to install.
      setPhase("idle");
      setProgress(null);
      notify(t("이미 최신 버전입니다"));
      onDismiss();
    } catch (e) {
      setError(toRpcError(e).message);
      setPhase("error");
    }
  };

  const pct = progress?.total ? Math.min(100, Math.round((progress.downloaded / progress.total) * 100)) : null;
  return (
    <div className="update-card" role="status">
      <Download size={16} className="accent-ic" />
      <div className="update-main">
        <b>
          {phase === "error"
            ? t("업데이트하지 못했습니다.")
            : phase === "installing"
              ? t("업데이트 받는 중")
              : t("새 버전 {version:이} 있습니다", { version: info.version ?? "" })}
        </b>
        {phase === "idle" && info.notes && <span className="update-notes">{info.notes}</span>}
        {phase === "installing" && (
          <>
            <div className={cx("bar", pct === null && "indeterminate")}>{pct !== null && <div className="bar-fill" style={{ width: `${pct}%` }} />}</div>
            <span className="update-notes">{pct !== null ? `${pct}%` : t("받는 중")} · {t("끝나면 다시 시작합니다.")}</span>
          </>
        )}
        {phase === "error" && (
          <>
            <span className="update-notes">{t("잠시 뒤 다시 시도하세요.")}</span>
            <Details text={error} />
          </>
        )}
        {phase !== "installing" && (
          <div className="update-acts">
            <Button variant="primary" className="xs" onClick={install}>
              {phase === "error" ? t("다시 시도") : t("업데이트")}
            </Button>
            <Button variant="ghost" className="xs" onClick={onDismiss}>
              {t("나중에")}
            </Button>
          </div>
        )}
      </div>
      {phase !== "installing" && (
        <button type="button" className="toast-x plain" aria-label={t("닫기")} onClick={onDismiss}>
          <X size={14} />
        </button>
      )}
    </div>
  );
}
