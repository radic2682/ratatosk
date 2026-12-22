import { useLayoutEffect, useRef, useState } from "react";
import { Activity, CircleAlert, Eye, EyeOff, GitCommitHorizontal, Info, Lock, ShieldCheck, Terminal, Timer, X, ZoomIn } from "lucide-react";
import { maskUrlsInText, splitDetails } from "../core/text";
import { Button, Checkbox, ErrorDialog, Modal, Spinner } from "../ui/primitives";
import { fmtNum } from "../core/time";
import { t } from "../i18n";
import { cx } from "../ui/util";
import { useMenu } from "../ui/Menu";
import { setZoom, useZoom, ZOOMS, zoomLabel } from "../ui/zoom";
import type { Busy, Toast } from "./useRepo";

export function BranchDialog({
  from,
  onCreate,
  onClose,
}: {
  from: string;
  onCreate: (name: string, checkout: boolean) => Promise<boolean>;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [checkout, setCheckout] = useState(true);
  const [busy, setBusy] = useState(false);
  const invalid = name.length > 0 && (!/^[\w./-]+$/.test(name) || name.endsWith("/") || name.endsWith(".") || name.includes("..") || name.startsWith("-"));
  const submit = async () => {
    if (!name || invalid || busy) return;
    setBusy(true);
    const ok = await onCreate(name.trim(), checkout);
    setBusy(false);
    if (ok) onClose();
  };
  return (
    <Modal
      title={t("새 브랜치")}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{t("취소")}</Button>
          <Button variant="primary" disabled={!name || invalid || busy} onClick={submit}>
            {busy && <Spinner />}
            {t("만들기")}
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label className="field-label" htmlFor="branch-name">
          {t("이름")}
        </label>
        <input
          id="branch-name"
          className={cx("input", invalid && "bad")}
          value={name}
          onChange={(e) => setName(e.target.value.replace(/\s/g, "-"))}
          placeholder="feature/name"
          data-autofocus
          spellCheck={false}
        />
        <p className={cx("field-hint", invalid && "bad")}>{invalid ? t("쓸 수 없는 이름입니다. 영문, 숫자와 - _ . / 만 됩니다.") : t("시작점: {from}", { from })}</p>
        <Checkbox checked={checkout} onChange={setCheckout} label={t("만들고 바로 전환")} />
      </form>
    </Modal>
  );
}

export function StatusBar({
  version,
  watchMode,
  commits,
  latency,
  compact,
  width,
  offline,
  stalled = false,
  readOnly = false,
}: {
  offline: boolean;
  /** A read-only view: its cached copy has no working tree to watch. */
  readOnly?: boolean;
  stalled?: boolean;
  version: string;
  watchMode: string;
  commits: number | null;
  latency: number | null;
  compact: boolean;
  /** The pane's width, to fit into it again when it changes. */
  width: number;
}) {
  const poll = watchMode !== "inotify";
  const agentless = version === "agentless";
  // What does not fit is left out, the least needed first: 1 the port note, 2 the commit count,
  // 3 the round trip (kept while it carries a warning), 4 the version's text. Starts over whenever
  // the pane or the content changes, before paint.
  const ref = useRef<HTMLDivElement>(null);
  const [drop, setDrop] = useState(0);
  useLayoutEffect(() => setDrop(0), [width, version, watchMode, offline, stalled, compact, readOnly, commits]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && drop < 4 && el.scrollWidth > el.clientWidth) setDrop(drop + 1);
  });
  const slow = stalled && !offline;
  return (
    <div className="floatbar" role="status" ref={ref}>
      {agentless ? (
        <span className="it" data-tip={t("서버에 아무것도 올리지 않고 sh와 git만으로 연결했습니다. 일부 기능은 쓸 수 없습니다.")}>
          <Terminal size={14} />
          {drop < 4 && t("설치 없이 연결됨")}
        </span>
      ) : (
        <span className={cx("it", !offline && "ok")} data-tip={drop < 4 ? t("서버에서 도는 ratatosk 버전") : `ratatosk serve ${version}`}>
          <ShieldCheck size={14} />
          {drop < 4 && (compact ? version : `ratatosk serve ${version}`)}
        </span>
      )}
      {(offline || !readOnly) && <span className="vsep" />}
      {offline ? (
        <span className="it warn">
          <EyeOff size={14} />
          {t("연결 끊김")}
        </span>
      ) : !readOnly ? (
        <span className={cx("it", poll && "warn")} data-tip={agentless ? t("설치 없이 연결하면 몇 초마다 확인합니다") : poll ? t("inotify를 쓸 수 없어 몇 초마다 확인합니다") : t("inotify로 파일 변경을 바로 받습니다")}>
          {poll ? <EyeOff size={14} /> : <Eye size={14} />}
          {poll ? t("주기 확인 중") : t("파일 감시 중")}
        </span>
      ) : null}
      {drop < 2 && (
        <>
          <span className="vsep" />
          <span className="it" data-tip={t("전체 커밋 수")}>
            <GitCommitHorizontal size={14} />
            {commits === null ? "…" : compact ? fmtNum(commits) : t("커밋 {n}개", { n: fmtNum(commits) })}
          </span>
        </>
      )}
      {(drop < 3 || slow) && <span className="vsep" />}
      {slow ? (
        <span className="it warn" data-tip={t("서버가 응답하지 않습니다")}>
          <Timer size={14} />
          {compact ? t("응답 없음") : t("서버가 응답하지 않습니다")}
        </span>
      ) : drop < 3 ? (
        <span className="it" data-tip={t("서버 왕복 시간")}>
          <Timer size={14} />
          {latency === null || offline ? "–" : `${latency}ms`}
        </span>
      ) : null}
      {!compact && drop < 1 && (
        <>
          <span className="vsep" />
          <span className="it" data-tip={t("ssh 연결 하나로만 오갑니다. 포트를 열거나 넘기지 않습니다.")}>
            <Lock size={14} />
            {t("포트 없음")}
          </span>
        </>
      )}
      <span className="vsep" />
      <ZoomPill />
    </div>
  );
}

/** 화면 크기 in the floating status bar: shows the zoom, click for the levels. */
function ZoomPill() {
  const zoom = useZoom();
  const menu = useMenu();
  return (
    <>
      <button
        type="button"
        className="it it-btn mono"
        aria-haspopup="menu"
        aria-label={t("화면 크기 {z}", { z: zoomLabel(zoom) })}
        data-tip={t("화면 크기")}
        data-tip-kbd="Ctrl + / −"
        onClick={(e) =>
          menu.openAt(
            e.currentTarget,
            ZOOMS.map((z) => ({ label: zoomLabel(z), checked: z === zoom, kbd: z === 1 ? "Ctrl 0" : undefined, onSelect: () => setZoom(z) })),
          )
        }
      >
        <ZoomIn size={14} />
        {zoomLabel(zoom)}
      </button>
      {menu.node}
    </>
  );
}

export function Toasts({ toasts, busy, onDismiss, onCancelBusy }: { toasts: Toast[]; busy: Busy | null; onDismiss: (id: number) => void; onCancelBusy: () => void }) {
  return (
    <div className="toasts" aria-live="polite">
      {busy && (
        <div className="toast progress">
          <Spinner />
          <div className="toast-main">
            <b>{busy.label}</b>
            <span className="t mono">{busy.line ? maskUrlsInText(busy.line) : t("시작하는 중")}</span>
          </div>
          {busy && (
            <button type="button" className="toast-x" aria-label={t("취소")} data-tip={t("취소")} onClick={onCancelBusy}>
              <X size={14} />
            </button>
          )}
        </div>
      )}
      {toasts.map((x) => (
        <div key={x.id} className={cx("toast", x.kind)}>
          {x.kind === "live" ? <Activity size={14} /> : x.kind === "error" ? <CircleAlert size={14} /> : <Info size={14} />}
          <div className="toast-main">
            <span>{x.text}</span>
            {x.sub && <span className="t">{x.sub}</span>}
          </div>
          {x.action && (
            <button
              type="button"
              className="toast-act"
              onClick={() => {
                onDismiss(x.id);
                x.action!.run();
              }}
            >
              {x.action.label}
            </button>
          )}
          {x.kind !== "live" && (
            <button type="button" className="toast-x" aria-label={t("닫기")} onClick={() => onDismiss(x.id)}>
              <X size={14} />
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

export function OfflineBanner({ detail, reconnecting, onReconnect }: { detail?: string | null; reconnecting: boolean; onReconnect: () => void }) {
  const [show, setShow] = useState(false);
  const parts = detail ? splitDetails(detail) : null;
  return (
    <div className="offline" role="alert">
      <CircleAlert size={15} />
      <b>{parts?.summary ?? t("서버 연결이 끊겼습니다.")}</b>
      <span className="offline-d">{t("다시 연결하면 그대로 이어집니다.")}</span>
      {parts?.detail && (
        <button type="button" className="link-btn" onClick={() => setShow(true)}>
          {t("자세히")}
        </button>
      )}
      {show && parts && <ErrorDialog title={t("서버 연결이 끊겼습니다.")} hint={parts.summary ?? t("다시 연결하면 그대로 이어집니다.")} detail={parts.detail} onClose={() => setShow(false)} />}
      <span className="flex1" />
      <Button variant="primary" className="xs" onClick={onReconnect} disabled={reconnecting}>
        {reconnecting && <Spinner size={12} />}
        {t("다시 연결")}
      </Button>
    </div>
  );
}

