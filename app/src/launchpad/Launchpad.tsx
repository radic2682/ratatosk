// Launchpad: a home view over every tab. Right: pull requests waiting for the user's review,
// their own open pull requests (CI and review state) and assigned issues, across all connected
// forge accounts (one aggregate call, only when accounts exist). Left: the open repositories'
// local state (branch, ahead/behind, uncommitted files), recent repositories and workspaces
// (named sets of repos to open together, shared as JSON files).
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowRight,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleX,
  Clock,
  Download,
  Ellipsis,
  FolderGit2,
  FolderOpen,
  GitPullRequest,
  GitPullRequestDraft,
  KeyRound,
  Layers,
  Plus,
  RefreshCw,
  TriangleAlert,
  Upload,
} from "lucide-react";
import { call, isDemoSession } from "../bridge";
import { openExternal } from "../app/AppMenu";
import { openSettings } from "../app/appEvents";
import type { Tab } from "../app/tabs";
import { isoToUnix, lpCounts, lpGroups, tabFor, type LpEntry, type LpFilter, type LpGroupId, type TabRepo } from "../core/launchpad";
import { baseName } from "../core/paths";
import { recentRepos } from "../core/storage";
import { agoTime } from "../core/time";
import { exportWorkspace, importWorkspace, loadWorkspaces, newWorkspaceId, saveWorkspaces, uniqueName, type Workspace, type WorkspaceRepo } from "../core/workspaces";
import { forge, onAccountsChanged, toForgeError, type CheckState, type Launchpad as LpData, type ForgeError } from "../forge/api";
import { PrDetailView } from "../forge/PrDetailView";
import { accountLabel, CHECK_LABEL, errorLine, prRef } from "../forge/util";
import { t } from "../i18n";
import type { Status } from "../protocol";
import { FormDialog } from "../repo/dialogs";
import { useMenu } from "../ui/Menu";
import { notify } from "../ui/notify";
import { Button, ConfirmDialog, IconButton, Modal, Spinner } from "../ui/primitives";
import { cx } from "../ui/util";
import { useScrollFade } from "../ui/useScrollFade";
import { workspaceFiles } from "./files";
import "../forge/forge.css";
import "./launchpad.css";

interface Local {
  status: Status | null;
  error: boolean;
}

const repoName = baseName;

const CHECK_ICON: Record<CheckState, typeof CircleCheck> = { success: CircleCheck, failure: CircleX, pending: Clock, none: CircleDashed };

/** CI state of a PR as an icon; the column is kept when nothing was looked up. */
function CheckIcon({ state }: { state: CheckState | null | undefined }) {
  if (!state) return <span className="lp-check" aria-hidden="true" />;
  const Icon = CHECK_ICON[state];
  const label = CHECK_LABEL()[state];
  return (
    <span className={cx("lp-check", state)} role="img" aria-label={label} data-tip={label}>
      <Icon size={14} />
    </span>
  );
}

function Seg({ value, onChange, counts, loading }: { value: LpFilter; onChange: (f: LpFilter) => void; counts: Record<LpGroupId, number>; loading: boolean }) {
  const opts: { id: LpFilter; label: string; n?: number }[] = [
    { id: "all", label: t("전체") },
    { id: "review", label: t("검토 요청"), n: counts.review },
    { id: "mine", label: t("내 PR"), n: counts.mine },
    { id: "issues", label: t("이슈"), n: counts.issues },
  ];
  return (
    <div className="lp-seg" role="tablist" aria-label={t("보기")}>
      {opts.map((o) => (
        <button key={o.id} type="button" role="tab" aria-selected={value === o.id} className={cx("lp-seg-b", value === o.id && "on")} data-autofocus={value === o.id ? true : undefined} onClick={() => onChange(o.id)}>
          {o.label}
          {o.n !== undefined && !loading && <span className="lp-seg-n">{o.n}</span>}
        </button>
      ))}
    </div>
  );
}

export function Launchpad({
  tabs,
  onClose,
  onJump,
  onOpenRepo,
  onOpenWorkspace,
}: {
  tabs: Tab[];
  onClose: () => void;
  onJump: (tabId: string) => void;
  onOpenRepo: (target: string, path: string) => void;
  onOpenWorkspace: (repos: WorkspaceRepo[]) => void;
}) {
  const [filter, setFilter] = useState<LpFilter>("all");
  const [data, setData] = useState<LpData | null>(null);
  const [hasAccounts, setHasAccounts] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(false);
  const [fatal, setFatal] = useState<ForgeError | null>(null);
  const [local, setLocal] = useState<Record<string, Local>>({});
  const [tabRepos, setTabRepos] = useState<TabRepo[]>([]);
  const [detail, setDetail] = useState<LpEntry | null>(null);
  const [confirm, setConfirm] = useState<ReactNode>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>(loadWorkspaces);
  const [form, setForm] = useState<{ kind: "new" } | { kind: "rename"; ws: Workspace } | null>(null);
  const menu = useMenu();
  const seq = useRef(0);
  const leftFade = useScrollFade<HTMLDivElement>();
  const rightFade = useScrollFade<HTMLDivElement>();

  const openTabs = useMemo(() => tabs.filter((x) => x.phase === "repo" && x.info && x.sessionId && !x.view), [tabs]);
  const tabsKey = openTabs.map((x) => `${x.id}:${x.sessionId}:${x.conn}`).join(",");

  // Forge lists: only when an account exists (accounts() reads a local file).
  const loadForge = useCallback(async () => {
    const n = ++seq.current;
    setFatal(null);
    let accounts;
    try {
      accounts = await forge.accounts();
    } catch (e) {
      if (n === seq.current) setFatal(toForgeError(e));
      return;
    }
    if (n !== seq.current) return;
    setHasAccounts(accounts.length > 0);
    if (!accounts.length) {
      setData(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const d = await forge.launchpad();
      if (n === seq.current) setData(d);
    } catch (e) {
      if (n === seq.current) setFatal(toForgeError(e));
    } finally {
      if (n === seq.current) setLoading(false);
    }
  }, []);

  // Local state of open repos: status per session (server requests; no network).
  const loadLocal = useCallback(async () => {
    const next: Record<string, Local> = {};
    const repos: TabRepo[] = [];
    await Promise.all(
      openTabs.map(async (x) => {
        if (x.conn !== "ready") {
          next[x.id] = { status: null, error: true };
          return;
        }
        try {
          const [st, refs] = await Promise.all([call(x.sessionId!, { type: "status" }, "status"), call(x.sessionId!, { type: "refs" }, "refs")]);
          next[x.id] = { status: st.status, error: false };
          if (!isDemoSession(x.sessionId)) {
            const found = await forge.detect(refs.refs.remotes.map((r) => ({ name: r.name, url: r.url ?? null })));
            for (const f of found) if (f.accountId && f.repo) repos.push({ tabId: x.id, accountId: f.accountId, repo: f.repo });
          }
        } catch {
          next[x.id] = { status: null, error: true };
        }
      }),
    );
    setLocal(next);
    setTabRepos(repos);
  }, [tabsKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    void loadForge();
  }, [loadForge]);
  useEffect(() => {
    void loadLocal();
  }, [loadLocal]);

  const refresh = () => {
    void loadForge();
    void loadLocal();
  };
  // 계정 연결 opens the settings over this view: read again when an account changes there.
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => onAccountsChanged(() => refreshRef.current()), []);

  const groups = lpGroups(data, filter);
  const counts = lpCounts(data);
  const errors = (data?.accounts ?? []).filter((a) => a.error);

  const askOpenUrl = (url: string) => {
    if (!/^https?:\/\//i.test(url)) return;
    setConfirm(
      <ConfirmDialog
        title={t("브라우저에서 열기")}
        message={t("기본 브라우저로 {url:을} 엽니다.", { url })}
        confirmLabel={t("열기")}
        onConfirm={() => void openExternal(url).catch(() => notify(t("브라우저를 열지 못했습니다"), "error"))}
        onClose={() => setConfirm(null)}
      />,
    );
  };

  // ───────────── workspaces ─────────────

  const store = (list: Workspace[]) => {
    setWorkspaces(list);
    saveWorkspaces(list);
  };
  const fromTabs = (): WorkspaceRepo[] => {
    const out: WorkspaceRepo[] = [];
    for (const x of tabs) {
      if (x.demo || x.view || !x.target) continue;
      const path = x.info?.root ?? x.restorePath ?? x.pendingRepo;
      if (path && !out.some((r) => r.target === x.target && r.path === path)) out.push({ target: x.target, path });
    }
    return out;
  };
  const exportWs = async (w: Workspace) => {
    try {
      const where = await workspaceFiles.save(w.name, exportWorkspace(w));
      if (where) notify(t("{name:을} 파일로 저장했습니다", { name: w.name }));
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e).split("\n")[0], "error");
    }
  };
  const importWs = async () => {
    let text: string | null;
    try {
      text = await workspaceFiles.open();
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e).split("\n")[0], "error");
      return;
    }
    if (text === null) return;
    const r = importWorkspace(text);
    if (!r.ok) {
      const why = { notJson: t("JSON 파일이 아닙니다."), notWorkspace: t("Ratatosk 작업 공간 파일이 아닙니다."), newer: t("더 새 버전의 Ratatosk에서 만든 파일입니다. Ratatosk를 업데이트하세요."), empty: t("열 수 있는 저장소가 없습니다.") }[r.error];
      notify(t("가져오지 못했습니다. {why}", { why }), "error");
      return;
    }
    const w = { ...r.workspace, name: uniqueName(r.workspace.name, workspaces.map((x) => x.name)) };
    store([...workspaces, w]);
    notify(r.dropped ? t("{name:을} 가져왔습니다. 저장소 {n}개는 주소가 올바르지 않아 뺐습니다.", { name: w.name, n: r.dropped }) : t("{name:을} 가져왔습니다", { name: w.name }));
  };
  const wsMenu = (el: HTMLElement, w: Workspace) =>
    menu.openAt(el, [
      { label: t("모두 열기"), icon: <FolderOpen size={13} />, onSelect: () => openWs(w) },
      { label: t("파일로 내보내기…"), icon: <Upload size={13} />, onSelect: () => void exportWs(w) },
      { label: t("열린 탭으로 바꾸기"), icon: <Layers size={13} />, disabled: !fromTabs().length, onSelect: () => store(workspaces.map((x) => (x.id === w.id ? { ...x, repos: fromTabs() } : x))) },
      { label: t("이름 바꾸기…"), onSelect: () => setForm({ kind: "rename", ws: w }) },
      { kind: "sep" },
      {
        label: t("지우기…"),
        danger: true,
        onSelect: () =>
          setConfirm(
            <ConfirmDialog
              title={t("작업 공간 지우기")}
              danger
              confirmLabel={t("지우기")}
              message={t("{name:을} 목록에서 지웁니다. 저장소와 내보낸 파일은 그대로입니다.", { name: w.name })}
              onConfirm={() => store(workspaces.filter((x) => x.id !== w.id))}
              onClose={() => setConfirm(null)}
            />,
          ),
      },
    ]);
  const openWs = (w: Workspace) => {
    onOpenWorkspace(w.repos);
    onClose();
  };

  // ───────────── rows ─────────────

  const openRow = (x: Tab) => {
    const l = local[x.id];
    const st = l?.status;
    const changes = st ? st.staged.length + st.unstaged.filter((f) => !st.staged.some((s) => s.path === f.path)).length : 0;
    return (
      <button key={x.id} type="button" className="lp-repo" onClick={() => (onJump(x.id), onClose())} data-tip={x.info!.root}>
        <FolderGit2 size={14} className="lp-repo-ic" />
        <span className="lp-repo-main">
          <span className="lp-repo-name">
            {x.info!.name}
            {x.demo ? <span className="tab-badge">{t("예제")}</span> : <span className="lp-repo-host">{x.hostLabel ?? x.target}</span>}
          </span>
          <span className="lp-repo-sub">
            {l?.error ? (
              <span className="lp-dim">{t("연결 끊김")}</span>
            ) : !st ? (
              <span className="lp-dim">{t("읽는 중")}</span>
            ) : (
              <>
                <span className="lp-branch mono">{st.branch ?? t("분리된 HEAD")}</span>
                {st.ahead > 0 && <span className="up" data-tip={t("올릴 커밋 {n}개", { n: st.ahead })}>↑{st.ahead}</span>}
                {st.behind > 0 && <span className="dn" data-tip={t("받을 커밋 {n}개", { n: st.behind })}>↓{st.behind}</span>}
                {changes > 0 && <span className="lp-changes">{t("바뀐 파일 {n}개", { n: changes })}</span>}
              </>
            )}
          </span>
        </span>
        <ArrowRight size={13} className="lp-go" />
      </button>
    );
  };

  const openKeys = new Set(tabs.filter((x) => x.target && !x.view).map((x) => `${x.target}\n${x.info?.root ?? x.restorePath ?? x.pendingRepo ?? ""}`));
  const recent = recentRepos()
    .filter((r) => !openKeys.has(`${r.target}\n${r.path}`))
    .slice(0, 6);

  const itemRow = (i: LpEntry) => {
    const tabId = tabFor(i, tabRepos);
    const when = isoToUnix(i.updatedAt);
    const Icon = !i.isPr ? CircleDot : i.draft ? GitPullRequestDraft : GitPullRequest;
    return (
      <div key={`${i.accountId}:${i.repo}#${i.number}:${i.isPr}`} className={cx("lp-item", detail && detail.number === i.number && detail.repo === i.repo && "on")}>
        <button
          type="button"
          className="lp-item-main"
          onClick={() => (i.isPr ? setDetail(i) : i.webUrl && askOpenUrl(i.webUrl))}
          data-tip={i.isPr ? undefined : t("브라우저에서 열기")}
        >
          <Icon size={14} className={cx("lp-item-ic", !i.isPr && "issue", i.draft && "draft")} />
          <span className="lp-item-text">
            <span className="lp-item-title">{i.title}</span>
            <span className="lp-item-meta">
              <span className="mono">
                {i.repo}
                {prRef(i.kind, i.number)}
              </span>
              <span>{i.author}</span>
              {when && <span>{agoTime(when)}</span>}
              {i.draft && <span className="lp-pill">{t("초안")}</span>}
              {i.labels.slice(0, 2).map((l) => (
                <span key={l} className="lp-pill">
                  {l}
                </span>
              ))}
            </span>
          </span>
          {i.isPr && i.review && i.review !== "none" && (
            <span className={cx("lp-review", i.review)} data-tip={i.review === "approved" ? t("승인됨") : t("변경 요청됨")}>
              {i.review === "approved" ? t("승인") : t("변경 요청")}
            </span>
          )}
          {i.isPr && <CheckIcon state={i.checks} />}
        </button>
        {tabId ? (
          <Button className="sm lp-tabbtn" onClick={() => (onJump(tabId), onClose())} tip={t("이 저장소 탭으로 갑니다")}>
            {t("탭으로")}
          </Button>
        ) : (
          // As wide as the button, so the badges line up in every row.
          <span className="btn sm lp-tabbtn lp-tabbtn-space" aria-hidden="true">
            {t("탭으로")}
          </span>
        )}
      </div>
    );
  };

  const groupTitle: Record<LpGroupId, string> = { review: t("검토 요청"), mine: t("내 PR"), issues: t("맡은 이슈") };
  const groupEmpty: Record<LpGroupId, string> = { review: t("검토를 기다리는 PR이 없습니다."), mine: t("열려 있는 내 PR이 없습니다."), issues: t("맡은 이슈가 없습니다.") };

  const right = (() => {
    if (fatal)
      return (
        <div className="empty-state tall">
          <TriangleAlert size={22} />
          <b>{t("목록을 불러오지 못했습니다")}</b>
          <span className="dim">{errorLine(fatal)}</span>
        </div>
      );
    if (hasAccounts === null || (loading && !data))
      return (
        <div className="lp-skel">
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="lp-item skel">
              <span className="sk" style={{ width: 220 + (i % 3) * 60 }} />
            </div>
          ))}
        </div>
      );
    if (!hasAccounts)
      return (
        <div className="empty-state tall lp-empty">
          <KeyRound size={22} />
          <b>{t("연결된 계정이 없습니다")}</b>
          <span className="dim">{t("설정의 계정에서 GitHub, GitLab, Gitea 계정을 연결하면 검토 요청, 내 PR, 맡은 이슈를 여기서 봅니다. 연결하기 전에는 네트워크를 쓰지 않습니다.")}</span>
          <Button variant="primary" onClick={() => openSettings("accounts")}>
            <Plus size={13} />
            {t("계정 연결")}
          </Button>
        </div>
      );
    return (
      <>
        {errors.map((a) => (
          <div key={a.accountId} className="lp-err" role="alert">
            <TriangleAlert size={13} />
            <span>
              <b>{accountLabel({ id: a.accountId, kind: a.kind, baseUrl: a.baseUrl, login: a.login, hosts: [] })}</b> {a.error ? errorLine(a.error) : ""}
            </span>
          </div>
        ))}
        {groups.map((g) => (
          <section key={g.id} className="lp-group" aria-label={groupTitle[g.id]}>
            {filter === "all" && (
              <h3 className="lp-gh">
                {groupTitle[g.id]}
                <span className="lp-gn">{g.items.length}</span>
              </h3>
            )}
            {g.items.length ? g.items.map(itemRow) : <div className="lp-none">{groupEmpty[g.id]}</div>}
          </section>
        ))}
        {data?.accounts.some((a) => a.truncated) && <p className="lp-note">{t("목록이 길어 앞부분만 보입니다.")}</p>}
      </>
    );
  })();

  return (
    <Modal title="Launchpad" onClose={() => (detail ? setDetail(null) : onClose())} width={1040}>
      <div className="lp">
        <div className="lp-bar">
          <Seg value={filter} onChange={setFilter} counts={counts} loading={!data} />
          <span className="flex1" />
          {loading && data && <Spinner size={13} />}
          <IconButton tip={t("새로 고침")} className="sm" disabled={loading} onClick={refresh}>
            <RefreshCw size={14} />
          </IconButton>
        </div>
        <div className="lp-cols">
          <div className={cx("lp-left", leftFade.cls)} ref={leftFade.ref}>
            <h3 className="lp-gh">
              {t("열린 저장소")}
              <span className="lp-gn">{openTabs.length}</span>
            </h3>
            {openTabs.length ? openTabs.map(openRow) : <div className="lp-none">{t("열린 저장소가 없습니다.")}</div>}
            {recent.length > 0 && (
              <>
                <h3 className="lp-gh">{t("최근 저장소")}</h3>
                {recent.map((r) => (
                  <button key={`${r.target}:${r.path}`} type="button" className="lp-repo" onClick={() => (onOpenRepo(r.target, r.path), onClose())} data-tip={r.path}>
                    <FolderGit2 size={14} className="lp-repo-ic dim" />
                    <span className="lp-repo-main">
                      <span className="lp-repo-name">
                        {r.name || repoName(r.path)}
                        <span className="lp-repo-host">{r.target}</span>
                      </span>
                      <span className="lp-repo-sub">
                        {r.branch && <span className="lp-branch mono">{r.branch}</span>}
                        <span className="lp-dim">{agoTime(r.at / 1000)}</span>
                      </span>
                    </span>
                    <span className="lp-open">{t("열기")}</span>
                  </button>
                ))}
              </>
            )}
            <h3 className="lp-gh">
              {t("작업 공간")}
              <span className="lp-gn">{workspaces.length}</span>
            </h3>
            {workspaces.map((w) => (
              <div key={w.id} className="lp-ws">
                <button type="button" className="lp-ws-main" onClick={() => openWs(w)} data-tip={w.repos.map((r) => `${r.target}:${r.path}`).join("\n")}>
                  <Layers size={14} className="lp-repo-ic" />
                  <span className="lp-repo-main">
                    <span className="lp-repo-name">{w.name}</span>
                    <span className="lp-repo-sub lp-dim">{t("저장소 {n}개", { n: w.repos.length })}</span>
                  </span>
                  <span className="lp-open">{t("모두 열기")}</span>
                </button>
                <IconButton tip={t("작업 공간 메뉴")} className="sm" onClick={(e) => wsMenu(e.currentTarget, w)}>
                  <Ellipsis size={14} />
                </IconButton>
              </div>
            ))}
            {!workspaces.length && <div className="lp-none">{t("열린 탭을 묶어 두면 한 번에 다시 엽니다. 파일로 팀과 나눌 수 있습니다.")}</div>}
            <div className="lp-ws-acts">
              <Button className="sm" disabled={!fromTabs().length} tip={fromTabs().length ? undefined : t("먼저 저장소를 여세요")} onClick={() => setForm({ kind: "new" })}>
                <Plus size={13} />
                {t("열린 탭으로 만들기")}
              </Button>
              <Button className="sm" onClick={() => void importWs()}>
                <Download size={13} />
                {t("가져오기")}
              </Button>
            </div>
          </div>
          <div className="lp-right">
            <div className={cx("lp-scroll", rightFade.cls)} ref={rightFade.ref}>
              {right}
            </div>
            {detail && (
              <PrDetailView
                key={`${detail.remoteUrl}#${detail.number}`}
                kind={detail.kind}
                remoteUrl={detail.remoteUrl}
                number={detail.number}
                canCheckout={false}
                checkoutTip={tabFor(detail, tabRepos) ? t("저장소 탭에서 받으세요") : t("이 저장소를 열면 받을 수 있습니다")}
                onCheckout={() => {}}
                onOpenUrl={askOpenUrl}
                onClose={() => setDetail(null)}
              />
            )}
          </div>
        </div>
      </div>
      {form && (
        <FormDialog
          title={form.kind === "new" ? t("작업 공간 만들기") : t("이름 바꾸기")}
          note={form.kind === "new" ? t("열린 저장소 {n}개를 묶습니다. 서버 주소와 경로만 저장합니다.", { n: fromTabs().length }) : undefined}
          fields={[{ key: "name", label: t("이름"), initial: form.kind === "rename" ? form.ws.name : "", placeholder: t("예: 결제 서비스") }]}
          confirmLabel={form.kind === "new" ? t("만들기") : t("바꾸기")}
          onSubmit={async (v) => {
            const name = v.name.slice(0, 80);
            if (form.kind === "new") store([...workspaces, { id: newWorkspaceId(), name: uniqueName(name, workspaces.map((x) => x.name)), repos: fromTabs() }]);
            else store(workspaces.map((x) => (x.id === form.ws.id ? { ...x, name } : x)));
            return true;
          }}
          onClose={() => setForm(null)}
        />
      )}
      {confirm}
      {menu.node}
    </Modal>
  );
}
