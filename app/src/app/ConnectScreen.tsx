import { useMemo, useState } from "react";
import { ArrowRight, BookOpen, Ellipsis, CircleAlert, FileCode2, FolderGit2, GitBranch, History, Lock, RotateCw, Server, UploadCloud, X } from "lucide-react";
import type { SavedSession } from "../core/session";
import { repoName } from "../core/session";
import type { HostEntry } from "../bridge";
import { copyDiagnostics } from "./AppMenu";
import { forgetRepo, recentRepos } from "../core/storage";
import { isSshTarget, splitDetails } from "../core/text";
import { agoTime } from "../core/time";
import { t } from "../i18n";
import { Logo } from "../ui/Logo";
import { Button, Details, IconButton, Spinner } from "../ui/primitives";
import { cx } from "../ui/util";
import { useMenu } from "../ui/Menu";
import { setHostMode, usePrefs } from "../core/prefs";
import type { ConnectMode } from "../bridge";
import { modeLabel, modeTip } from "./settingsText";
import { hostAddress, hostLabel, type Tab } from "./tabs";

export function ConnectScreen({
  tab,
  hosts,
  hostsError,
  onConnect,
  onCancel,
  onRetryHosts,
  onDemo,
  offer,
  onRestore,
  onDismissOffer,
}: {
  tab: Tab;
  hosts: HostEntry[] | null;
  hostsError: string | null;
  onConnect: (target: string, repoPath?: string) => void;
  onCancel: () => void;
  onRetryHosts: () => void;
  /** Opens the built-in example repo (no server). */
  onDemo: () => void;
  /** Last session's tabs, offered until taken or dismissed. */
  offer: SavedSession | null;
  onRestore: (s: SavedSession) => void;
  onDismissOffer: () => void;
}) {
  const prefs = usePrefs();
  const menu = useMenu();
  const [free, setFree] = useState("");
  const [recentTick, setRecentTick] = useState(0);
  const busy = tab.conn === "connecting" || tab.conn === "uploading" || (tab.conn === "ready" && !!tab.pendingRepo);
  const recents = useMemo(() => recentRepos().slice(0, 6), [recentTick]); // eslint-disable-line react-hooks/exhaustive-deps
  const freeValid = isSshTarget(free);
  const errParts = tab.error ? splitDetails(tab.error) : null;

  const status = (target: string) => {
    if (!busy || tab.target !== target) return null;
    const uploading = tab.conn === "uploading";
    return (
      <span className="row-state">
        {uploading ? <UploadCloud size={14} /> : <Spinner />}
        {uploading ? t("서버 프로그램 올리는 중") : tab.conn === "ready" ? t("저장소 여는 중") : t("연결 중")}
      </span>
    );
  };

  return (
    <div className="pane connect-pane">
      <div className="connect">
        <div className="connect-head">
          <Logo size={44} />
          <div>
            <h1>{t("서버에 연결")}</h1>
            <p>{t("~/.ssh/config의 서버를 고르거나 주소를 입력하세요.")}</p>
          </div>
        </div>

        {offer && !busy && (
          <div className="restore-offer" role="region" aria-label={t("지난 탭")}>
            <History size={16} className="accent-ic" />
            <div className="restore-offer-text">
              <b>{t("지난번에 열어 둔 탭 {n}개", { n: offer.tabs.length })}</b>
              <span className="ellipsis">{offer.tabs.map((x) => (x.path ? repoName(x.path) : hosts ? hostLabel(x.target, hosts) : x.target)).join(", ")}</span>
            </div>
            <Button variant="ghost" onClick={onDismissOffer}>
              {t("닫기")}
            </Button>
            <Button variant="primary" onClick={() => onRestore(offer)}>
              {t("다시 열기")}
            </Button>
          </div>
        )}

        <form
          className="free"
          onSubmit={(e) => {
            e.preventDefault();
            if (freeValid && !busy) onConnect(free.trim());
          }}
        >
          <input
            className="input"
            placeholder="user@host:port"
            value={free}
            onChange={(e) => setFree(e.target.value)}
            spellCheck={false}
            autoCapitalize="off"
            aria-label={t("ssh 주소")}
            disabled={busy}
          />
          <Button variant="primary" type="submit" disabled={!freeValid || busy}>
            {t("연결")}
            <ArrowRight size={14} />
          </Button>
        </form>

        {busy && (
          <div className="connecting" role="status">
            <div className="connecting-top">
              {tab.conn === "uploading" ? <UploadCloud size={16} /> : <Spinner size={16} />}
              <div className="connecting-text">
                <b>
                  {tab.conn === "uploading"
                    ? t("서버에 ratatosk를 올리는 중")
                    : tab.conn === "ready"
                      ? t("저장소 여는 중")
                      : t("{host}에 연결하는 중", { host: tab.hostLabel ?? tab.target ?? "" })}
                </b>
                <span>
                  {tab.connDetail ??
                    (tab.conn === "uploading"
                      ? t("처음 한 번만 올립니다.")
                      : tab.conn === "ready"
                        ? tab.pendingRepo
                        : t("ssh로 접속해 서버 버전을 확인합니다."))}
                </span>
              </div>
              <Button variant="ghost" onClick={onCancel}>
                {t("취소")}
              </Button>
            </div>
            <div className={cx("bar", "indeterminate")} />
          </div>
        )}

        {tab.error && !busy && (
          <div className="alert error" role="alert">
            <CircleAlert size={16} />
            <div>
              <b>{errParts?.summary ?? t("서버에 연결하지 못했습니다.")}</b>
              {!errParts?.summary && <span className="alert-text">{t("주소와 포트를 확인하세요.")}</span>}
              <Details text={errParts?.detail ?? ""} />
              <button type="button" className="link-btn" onClick={() => copyDiagnostics(tab.error)}>
                {t("진단 정보 복사")}
              </button>
            </div>
            {tab.target && (
              <Button onClick={() => onConnect(tab.target!, tab.pendingRepo)}>
                <RotateCw size={13} />
                {t("다시 시도")}
              </Button>
            )}
          </div>
        )}

        <section data-tour="hosts">
          <h3>
            {t("ssh 설정의 서버")}
            {hosts && hosts.length > 0 && <span className="count">{hosts.length}</span>}
          </h3>
          {hostsError ? (
            <div className="empty-box">
              <p>{t("~/.ssh/config를 읽지 못했습니다.")}</p>
              <Details text={hostsError} />
              <Button onClick={onRetryHosts}>
                <RotateCw size={13} />
                {t("다시 읽기")}
              </Button>
            </div>
          ) : hosts === null ? (
            <div className="host-list">
              {[0, 1, 2].map((i) => (
                <div key={i} className="host skel">
                  <span className="sk sk-ic" />
                  <span className="sk" style={{ width: 90 + i * 30 }} />
                </div>
              ))}
            </div>
          ) : hosts.length === 0 ? (
            <div className="empty-box">
              <div className="empty-box-head">
                <FileCode2 size={16} />
                <b>{t("~/.ssh/config에 서버가 없습니다")}</b>
              </div>
              <p className="dim">{t("이 목록은 ~/.ssh/config의 Host 항목으로 채웁니다. 지금은 위 칸에 주소를 입력해 바로 연결할 수 있습니다.")}</p>
              <pre className="cfg selectable">{"Host dev-server\n  HostName dev.example.com\n  User dev"}</pre>
            </div>
          ) : (
            <div className="host-list">
              {hosts.map((h) => {
                const mode = prefs.hostModes[h.alias];
                return (
                  <div key={h.alias} className="host-row">
                    <button type="button" className={cx("host", tab.target === h.alias && busy && "busy")} disabled={busy} onClick={() => onConnect(h.alias)}>
                      <Server size={16} className="host-ic" />
                      <span className="host-name">{h.alias}</span>
                      <span className="host-addr">{hostAddress(h)}</span>
                      {h.proxyJump && <span className="chip">{t("{via} 거쳐", { via: h.proxyJump })}</span>}
                      {mode && mode !== "auto" && <span className="chip">{modeLabel(mode)}</span>}
                      <span className="flex1" />
                      {status(h.alias) ?? <ArrowRight size={14} className="host-go" />}
                    </button>
                    {!busy && (
                      <IconButton
                        tip={t("연결 방식")}
                        className="host-more"
                        aria-haspopup="menu"
                        onClick={(e) =>
                          menu.openAt(e.currentTarget, [
                            { kind: "header", label: t("연결 방식") },
                            ...(["auto", "agent", "agentless"] as ConnectMode[]).map((m) => ({
                              label: modeLabel(m),
                              tip: modeTip(m),
                              checked: (mode ?? prefs.connectMode) === m,
                              onSelect: () => setHostMode(h.alias, m === prefs.connectMode ? null : m),
                            })),
                          ])
                        }
                      >
                        <Ellipsis size={15} />
                      </IconButton>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          <p className="connect-note">
            <Lock size={12} />
            {t("서버에는 작은 실행 파일 하나만 올리고, 포트는 열지 않습니다.")}
          </p>
        </section>

        <button type="button" className="demo-row" onClick={onDemo} disabled={busy}>
          <BookOpen size={16} className="host-ic accent-ic" />
          <span className="demo-text">
            <b>{t("예제 저장소로 둘러보기")}</b>
            <span>{t("서버 없이 예제 저장소를 엽니다. 네트워크를 쓰지 않습니다.")}</span>
          </span>
          <ArrowRight size={14} className="host-go" />
        </button>

        {recents.length > 0 && (
          <section>
            <h3>{t("최근 저장소")}</h3>
            <div className="host-list">
              {recents.map((r) => (
                <div key={r.target + r.path} className="recent-row">
                  <button type="button" className="host" disabled={busy} onClick={() => onConnect(r.target, r.path)}>
                    <FolderGit2 size={16} className="host-ic accent-ic" />
                    <span className="host-name">{r.name}</span>
                    {r.branch && (
                      <span className="recent-branch mono">
                        <GitBranch size={11} />
                        {r.branch}
                      </span>
                    )}
                    <span className="host-addr">
                      {hosts ? hostLabel(r.target, hosts) : r.target} · {r.path}
                    </span>
                    <span className="flex1" />
                    {status(r.target) ?? <span className="host-when">{agoTime(r.at / 1000)}</span>}
                  </button>
                  <IconButton
                    tip={t("목록에서 빼기")}
                    className="recent-x"
                    onClick={() => {
                      forgetRepo(r.target, r.path);
                      setRecentTick((x) => x + 1);
                    }}
                  >
                    <X size={14} />
                  </IconButton>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
      {menu.node}
    </div>
  );
}
