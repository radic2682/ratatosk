import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, BookOpen, ChevronDown, ChevronUp, Ellipsis, CircleAlert, Download, FileCode2, FolderGit2, GitBranch, History, Lock, Monitor, Pin, PinOff, RotateCw, Server, UploadCloud, X } from "lucide-react";
import pkg from "../../package.json";
import type { SavedSession } from "../core/session";
import { repoName } from "../core/session";
import { isLocalTarget, LOCAL_TARGET, type HostEntry } from "../bridge";
import { copyDiagnostics } from "./AppMenu";
import { openSettings } from "./appEvents";
import { connectError } from "./connectError";
import { forgetRepo, homeRepos, readJson, setPinned, writeJson } from "../core/storage";
import { filterHosts, HOSTS_EXPANDED_KEY, HOSTS_SHOWN } from "../core/hostFilter";
import { moveActive } from "../core/cloneRepos";
import type { ForgeRepo } from "../forge/api";
import { isSshTarget } from "../core/text";
import { agoTime } from "../core/time";
import { t } from "../i18n";
import { Logo } from "../ui/Logo";
import { Button, Details, IconButton, Modal, Spinner } from "../ui/primitives";
import { cx } from "../ui/util";
import { useMenu } from "../ui/Menu";
import { setHostMode, usePrefs } from "../core/prefs";
import type { ConnectMode } from "../bridge";
import { modeLabel, modeTip } from "./settingsText";
import { CloneRepoList, useConnectedAccounts } from "./CloneRepoList";
import { hostAddress, hostLabel, type Tab } from "./tabs";

/** Recent repositories shown before 더 보기 (pinned ones always show). */
const RECENT_SHOWN = 6;

/** A `git` login is a git hosting endpoint (GitHub, Forgejo...): it runs no shell, so nothing can be cloned there. */
const gitOnly = (user: string | null | undefined) => user === "git";

export function ConnectScreen({
  tab,
  hosts,
  hostsError,
  onConnect,
  onOpenView,
  onPlaceShown,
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
  /** `cloneRepo`: connect, then open the repo picker with the Clone dialog filled in for it. */
  onConnect: (target: string, repoPath?: string, cloneRepo?: ForgeRepo) => void;
  /** Opens a repository of a connected account read-only in this tab (no folder, nothing can change). */
  onOpenView: (repo: ForgeRepo, accountId: string) => void;
  /** The place chooser was opened from `tab.choosePlace`; the tab can forget it. */
  onPlaceShown: () => void;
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
  const [recentAll, setRecentAll] = useState(false);
  const recents = useMemo(() => homeRepos(), [recentTick]); // eslint-disable-line react-hooks/exhaustive-deps
  // Pinned repos always show; the rest fill up to RECENT_SHOWN until 더 보기.
  const collapsed = Math.max(RECENT_SHOWN, recents.filter((r) => r.pinned).length);
  const shown = recentAll ? recents : recents.slice(0, collapsed);
  const freeValid = isSshTarget(free);
  const accounts = useConnectedAccounts();
  const [cloneRepo, setCloneRepo] = useState<ForgeRepo | null>(() => tab.choosePlace ?? null);
  // A read-only tab's Clone button opens the chooser here; the hand-off is used up once it shows.
  useEffect(() => {
    if (tab.choosePlace) onPlaceShown();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // The address box doubles as a filter of the ssh host list; Up/Down then walk the rows.
  const [hostsAll, setHostsAll] = useState(() => readJson<unknown>(HOSTS_EXPANDED_KEY, false) === true);
  const [activeHost, setActiveHost] = useState(-1);
  const hostsRef = useRef<HTMLDivElement>(null);
  const query = free.trim();
  const filtering = query !== "";
  const matches = useMemo(() => (hosts ? filterHosts(hosts, query) : []), [hosts, query]);
  const listed = filtering || hostsAll ? matches : matches.slice(0, HOSTS_SHOWN);
  useEffect(() => {
    if (activeHost >= 0) hostsRef.current?.querySelector<HTMLElement>(`[data-i="${activeHost}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [activeHost]);
  const toggleHosts = () => {
    setHostsAll(!hostsAll);
    writeJson(HOSTS_EXPANDED_KEY, !hostsAll);
  };
  // Enter: the highlighted row, else what was typed, else the only host that matches.
  const submitFree = () => {
    if (busy) return;
    const row = listed[activeHost];
    if (filtering && row) onConnect(row.alias);
    else if (freeValid) onConnect(query);
    else if (filtering && matches.length === 1) onConnect(matches[0].alias);
  };
  const onFreeKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && filtering && listed.length) {
      e.preventDefault();
      setActiveHost((i) => moveActive(i, e.key === "ArrowDown" ? 1 : -1, listed.length));
    } else if (e.key === "Enter") {
      e.preventDefault();
      submitFree();
    }
  };
  // Servers used before that ~/.ssh/config does not list, for the place chooser.
  const otherServers = useMemo(() => {
    const known = new Set((hosts ?? []).map((h) => h.alias));
    return [...new Set(recents.map((r) => r.target))].filter((x) => !isLocalTarget(x) && !known.has(x) && !gitOnly(x.split("@")[0]));
  }, [hosts, recents]);
  const cloneTo = (target: string) => {
    const repo = cloneRepo;
    setCloneRepo(null);
    if (repo) onConnect(target, undefined, repo);
  };
  const err = tab.error ? connectError(tab.error) : null;
  const [aboutServer, setAboutServer] = useState(false);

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
            <p>{t("이 컴퓨터를 열거나 ~/.ssh/config의 서버를 고르세요. 주소를 입력해도 됩니다.")}</p>
          </div>
        </div>

        {offer && !busy && (
          <div className="restore-offer" role="region" aria-label={t("지난 탭")}>
            <History size={16} className="accent-ic" />
            <div className="restore-offer-text">
              <b>{t("지난번에 열어 둔 탭 {n}개", { n: offer.tabs.length })}</b>
              <span className="ellipsis">{offer.tabs.map((x) => (x.path ? repoName(x.path) : hostLabel(x.target, hosts ?? []))).join(", ")}</span>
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
            submitFree();
          }}
        >
          <input
            className="input"
            placeholder={t("서버 이름 또는 user@host:port")}
            value={free}
            onChange={(e) => {
              setFree(e.target.value);
              setActiveHost(-1);
            }}
            onKeyDown={onFreeKey}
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
                  {tab.view
                    ? tab.viewSync
                      ? t("{name:을} 가져오는 중", { name: tab.view.repo.fullName })
                      : t("{name:을} 여는 중", { name: tab.view.repo.fullName })
                    : tab.conn === "uploading"
                      ? t("서버에 ratatosk를 올리는 중")
                      : tab.conn === "ready"
                        ? t("저장소 여는 중")
                        : t("{host}에 연결하는 중", { host: tab.hostLabel ?? tab.target ?? "" })}
                </b>
                <span>
                  {tab.view
                    ? tab.viewSync
                      ? t("처음 한 번은 시간이 걸립니다. 다음부터는 바뀐 것만 받습니다.")
                      : t("이 컴퓨터에서 서버 프로그램을 시작합니다.")
                    : (isLocalTarget(tab.target) ? null : tab.connDetail) ??
                    (tab.conn === "uploading"
                      ? t("처음 한 번만 올립니다.")
                      : tab.conn === "ready"
                        ? tab.pendingRepo
                        : isLocalTarget(tab.target)
                          ? t("이 컴퓨터에서 서버 프로그램을 시작합니다.")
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

        {err && !busy && (
          <div className="alert error" role="alert">
            <CircleAlert size={16} />
            <div>
              <b>{tab.view ? t("{name:을} 열지 못했습니다.", { name: tab.view.repo.fullName }) : tab.target ? t("{host}에 연결하지 못했습니다.", { host: tab.hostLabel ?? tab.target }) : t("서버에 연결하지 못했습니다.")}</b>
              {err.advice && <span className="alert-text">{err.advice}</span>}
              {err.last && <span className="alert-last mono selectable">{err.last}</span>}
              <Details text={err.detail} />
              <button type="button" className="link-btn" onClick={() => copyDiagnostics(tab.error)}>
                {t("진단 정보 복사")}
              </button>
            </div>
            {tab.target && (
              <Button onClick={() => (tab.view ? onOpenView(tab.view.repo, tab.view.accountId) : onConnect(tab.target!, tab.pendingRepo, tab.pendingClone))}>
                <RotateCw size={13} />
                {t("다시 시도")}
              </Button>
            )}
          </div>
        )}

        {recents.length > 0 && (
          <section className="recents" aria-label={t("최근 저장소")}>
            <h3>
              {t("최근 저장소")}
              <span className="count">{recents.length}</span>
            </h3>
            <div className="host-list">
              {shown.map((r) => (
                <div key={`${r.target} ${r.path}`} className={cx("recent-row", r.pinned && "pinned")}>
                  <button type="button" className={cx("host", tab.target === r.target && tab.pendingRepo === r.path && busy && "busy")} disabled={busy} onClick={() => onConnect(r.target, r.path)}>
                    <FolderGit2 size={16} className="host-ic accent-ic" />
                    <span className="host-name">{r.name}</span>
                    {r.branch && (
                      <span className="recent-branch mono">
                        <GitBranch size={11} />
                        {r.branch}
                      </span>
                    )}
                    <span className="host-addr">
                      {isLocalTarget(r.target) ? <span className="addr-place">{t("이 컴퓨터")}</span> : hostLabel(r.target, hosts ?? [])} · {r.path}
                    </span>
                    <span className="flex1" />
                    {(tab.pendingRepo === r.path && status(r.target)) || (
                      <span className="host-when">
                        {r.pinned && <Pin size={12} className="recent-pin" aria-hidden="true" />}
                        {agoTime(r.at / 1000)}
                      </span>
                    )}
                  </button>
                  {!busy && (
                    <div className="recent-acts">
                      <IconButton
                        tip={r.pinned ? t("고정 풀기") : t("맨 위에 고정")}
                        className={cx("recent-act", r.pinned && "on")}
                        aria-pressed={r.pinned}
                        onClick={() => {
                          setPinned(r.target, r.path, !r.pinned);
                          setRecentTick((x) => x + 1);
                        }}
                      >
                        {r.pinned ? <PinOff size={14} /> : <Pin size={14} />}
                      </IconButton>
                      <IconButton
                        tip={t("목록에서 빼기")}
                        className="recent-act"
                        onClick={() => {
                          forgetRepo(r.target, r.path);
                          setRecentTick((x) => x + 1);
                        }}
                      >
                        <X size={14} />
                      </IconButton>
                    </div>
                  )}
                </div>
              ))}
              {recents.length > collapsed && (
                <button type="button" className="recent-more" aria-expanded={recentAll} onClick={() => setRecentAll(!recentAll)}>
                  {recentAll ? t("접기") : t("{n}개 더 보기", { n: recents.length - collapsed })}
                  {recentAll ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                </button>
              )}
            </div>
          </section>
        )}

        <section data-tour="hosts">
          <div className="host-list local-list">
            <div className="local-row">
              <button type="button" className={cx("host local", tab.target === LOCAL_TARGET && !tab.pendingRepo && busy && "busy")} disabled={busy} onClick={() => onConnect(LOCAL_TARGET)}>
                <Monitor size={16} className="host-ic accent-ic" />
                <span className="host-name">{t("이 컴퓨터")}</span>
                <span className="host-addr">{t("ssh 없이 이 컴퓨터의 폴더를 엽니다")}</span>
                <span className="flex1" />
                {(!tab.pendingRepo && status(LOCAL_TARGET)) || <ArrowRight size={14} className="host-go" />}
              </button>
            </div>
          </div>
          <h3>
            {t("ssh 설정의 서버")}
            {hosts && hosts.length > 0 && <span className="count">{filtering ? `${matches.length} / ${hosts.length}` : hosts.length}</span>}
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
          ) : filtering && matches.length === 0 ? (
            <div className="empty-box">
              <p>{t("일치하는 서버가 없습니다")}</p>
            </div>
          ) : (
            <div className="host-list" ref={hostsRef}>
              {listed.map((h, i) => {
                const mode = prefs.hostModes[h.alias];
                return (
                  <div key={h.alias} className="host-row">
                    <button type="button" data-i={i} className={cx("host", i === activeHost && "act", tab.target === h.alias && !tab.pendingRepo && busy && "busy")} disabled={busy} onClick={() => onConnect(h.alias)}>
                      <Server size={16} className="host-ic" />
                      <span className="host-name">{h.alias}</span>
                      <span className="host-addr">{hostAddress(h)}</span>
                      {h.proxyJump && <span className="chip">{t("{via} 거쳐", { via: h.proxyJump })}</span>}
                      {mode && mode !== "auto" && <span className="chip">{modeLabel(mode)}</span>}
                      <span className="flex1" />
                      {(!tab.pendingRepo && status(h.alias)) || <ArrowRight size={14} className="host-go" />}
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
              {!filtering && hosts.length > HOSTS_SHOWN && (
                <button type="button" className="recent-more" aria-expanded={hostsAll} onClick={toggleHosts}>
                  {hostsAll ? t("접기") : t("모두 보기 ({n})", { n: hosts.length })}
                  {hostsAll ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
                </button>
              )}
            </div>
          )}
          <p className="connect-note">
            <Lock size={12} />
            {t("서버에는 작은 실행 파일 하나만 올리고, 포트는 열지 않습니다.")}
            <button type="button" className="link-btn inline" aria-expanded={aboutServer} onClick={() => setAboutServer(!aboutServer)}>
              {aboutServer ? t("접기") : t("자세히")}
            </button>
          </p>
          {aboutServer && (
            <dl className="connect-about">
              <dt>{t("위치")}</dt>
              <dd>
                <code className="selectable">{`~/.ratatosk/bin/${pkg.version}/ratatosk`}</code>
              </dd>
              <dt>{t("실행")}</dt>
              <dd>{t("연결되어 있는 동안만 돌고, 연결이 끊기면 끝납니다.")}</dd>
              <dt>{t("지우는 법")}</dt>
              <dd>
                <code className="selectable">rm -rf ~/.ratatosk</code>
                <span>{t("서버에서 실행하세요. 다시 연결하면 또 올립니다.")}</span>
              </dd>
              <dt>{t("올리지 않으려면")}</dt>
              <dd>
                {t("연결 방식에서 '설치 없이'를 고르면 프로그램을 올리지 않고 서버의 sh와 git만 씁니다. 서버별로는 목록의 서버 메뉴에서, 기본값은 설정에서 고릅니다.")}{" "}
                <button type="button" className="link-btn inline" onClick={() => openSettings("general")}>
                  {t("설정 열기")}
                </button>
              </dd>
            </dl>
          )}
        </section>

        {accounts && accounts.length > 0 && (
          <CloneRepoList key={accounts.map((a) => a.id).join()} accounts={accounts} compact disabled={busy} onPick={(repo, accountId) => onOpenView(repo, accountId)} onClone={(repo) => setCloneRepo(repo)} />
        )}

        <button type="button" className="demo-row" onClick={onDemo} disabled={busy}>
          <BookOpen size={16} className="host-ic accent-ic" />
          <span className="demo-text">
            <b>{t("예제 저장소로 둘러보기")}</b>
            <span>{t("서버 없이 예제 저장소를 엽니다. 네트워크를 쓰지 않습니다.")}</span>
          </span>
          <ArrowRight size={14} className="host-go" />
        </button>
      </div>
      {cloneRepo && (
        <Modal
          title={t("어디에 Clone할까요?")}
          icon={<Download size={18} className="accent-ic" />}
          width={440}
          onClose={() => setCloneRepo(null)}
          footer={<Button onClick={() => setCloneRepo(null)}>{t("취소")}</Button>}
        >
          <p className="clone-place-repo mono">{cloneRepo.fullName}</p>
          <div className="clone-places">
            <div className="host-list">
              <button type="button" className="host local" data-autofocus onClick={() => cloneTo(LOCAL_TARGET)}>
                <Monitor size={16} className="host-ic accent-ic" />
                <span className="host-name">{t("이 컴퓨터")}</span>
                <span className="flex1" />
                <ArrowRight size={14} className="host-go" />
              </button>
              {(hosts ?? []).filter((h) => !gitOnly(h.user)).map((h) => (
                <button key={h.alias} type="button" className="host" onClick={() => cloneTo(h.alias)}>
                  <Server size={16} className="host-ic" />
                  <span className="host-name">{h.alias}</span>
                  <span className="host-addr">{hostAddress(h)}</span>
                  <span className="flex1" />
                  <ArrowRight size={14} className="host-go" />
                </button>
              ))}
            </div>
            {otherServers.length > 0 && (
              <>
                <h3>{t("최근에 쓴 서버")}</h3>
                <div className="host-list">
                  {otherServers.map((x) => (
                    <button key={x} type="button" className="host" onClick={() => cloneTo(x)}>
                      <Server size={16} className="host-ic" />
                      <span className="host-name">{x}</span>
                      <span className="flex1" />
                      <ArrowRight size={14} className="host-go" />
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>
        </Modal>
      )}
      {menu.node}
    </div>
  );
}
