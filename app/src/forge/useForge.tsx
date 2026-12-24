// Ties the forge features into a repository tab: detects the forge from the remotes, loads the
// open PRs (only when an account serves the repo), and gives RepoView a sidebar section, the
// detail view over the graph pane, a branch menu item and an after-Push offer.
// Nothing here makes a request without a connected account; the example repo never does.
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Copy, Download, ExternalLink, GitPullRequestCreate, PanelRight } from "lucide-react";
import { call } from "../bridge";
import { maskUrl } from "../core/text";
import { openExternal } from "../app/AppMenu";
import { openSettings } from "../app/appEvents";
import { isDemo } from "../demo";
import { t } from "../i18n";
import type { Branch, Remote, Request } from "../protocol";
import type { MenuItem } from "../ui/Menu";
import { notify } from "../ui/notify";
import { dropAvatarTab, setAvatarRemotes } from "../ui/avatars";
import { ConfirmDialog } from "../ui/primitives";
import type { ErrorState, RunOptions, Toast } from "../repo/useRepo";
import { forge, onAccountsChanged, toForgeError, type ForgeError, type Issue, type Listed, type PrSummary, type RemoteForge, type RemoteIn } from "./api";
import { CreatePrDialog, type PrTarget } from "./CreatePrDialog";
import { ForgeSection, type Loadable } from "./ForgeSection";
import { PrDetailView } from "./PrDetailView";
import { checkoutStart, defaultBase, errorLine, localBranchName, pickRemote, prRef, prWord, rememberRepo, splitUpstream, unconnected } from "./util";
import "./forge.css";

export interface ForgeHost {
  /** False for the built-in example repo: never any forge traffic. */
  enabled: boolean;
  offline: boolean;
  sessionId: string;
  remotes: Remote[] | null;
  local: Branch[];
  headBranch: string | null;
  run: (req: Request, failTitle: string, opts?: RunOptions) => Promise<boolean>;
  open: (d: (close: () => void) => ReactNode) => void;
  toast: (t: Omit<Toast, "id">, ms?: number) => void;
  setError: (e: ErrorState | null) => void;
  menu: { open: (e: { clientX: number; clientY: number; preventDefault?: () => void; currentTarget?: EventTarget | null }, items: MenuItem[]) => void };
  /** Pushes a local branch (sets the upstream); used when a PR needs the branch on the remote first. */
  push: (branch: string) => Promise<boolean>;
  /** A read-only view: PRs and issues are listed and read, nothing is created or checked out. */
  readOnly?: boolean;
}

const idle = <T,>(): Loadable<T> => ({ data: null, loading: false, error: null });

export function useForge(h: ForgeHost) {
  const [found, setFound] = useState<RemoteForge[]>([]);
  const [accountsGen, setAccountsGen] = useState(0);
  const [prs, setPrs] = useState<Loadable<Listed<PrSummary>>>(idle);
  const [issues, setIssues] = useState<Loadable<Listed<Issue>>>(idle);
  const [detail, setDetail] = useState<number | null>(null);
  const hRef = useRef(h);
  hRef.current = h;

  const remotesIn: RemoteIn[] = useMemo(() => (h.remotes ?? []).map((r) => ({ name: r.name, url: r.url ?? null })), [h.remotes]);
  const remotesKey = JSON.stringify(remotesIn);

  useEffect(() => onAccountsChanged(() => setAccountsGen((g) => g + 1)), []);
  useEffect(() => () => dropAvatarTab(h.sessionId), [h.sessionId]);

  // Which forge each remote is on. Local only: no network. Profile photos from connected
  // accounts use the same answer, so they only ever go to this repository's servers.
  useEffect(() => {
    const photos = (f: RemoteForge[]) => setAvatarRemotes(h.sessionId, f.filter((r) => r.accountId).map((r) => r.url));
    if (!h.enabled || !remotesIn.length) {
      photos([]);
      return setFound([]);
    }
    let alive = true;
    forge
      .detect(remotesIn)
      .then((f) => {
        if (!alive) return;
        setFound(f);
        photos(f);
      })
      .catch(() => {
        if (!alive) return;
        setFound([]);
        photos([]);
      });
    return () => {
      alive = false;
    };
  }, [h.enabled, remotesKey, accountsGen]); // eslint-disable-line react-hooks/exhaustive-deps

  const target = pickRemote(found);
  const hint = target ? null : unconnected(found);
  const kind = target?.kind ?? hint?.kind ?? null;
  const word = prWord(kind);
  const targetUrl = target?.url ?? null;

  useEffect(() => {
    if (target?.accountId && target.repo) rememberRepo(target.accountId, target.repo);
  }, [target?.accountId, target?.repo]);

  const seq = useRef(0);
  const loadPrs = useCallback(async () => {
    if (!targetUrl) return;
    const n = ++seq.current;
    setPrs((p) => ({ ...p, loading: true, error: null }));
    try {
      const data = await forge.listPrs(targetUrl, "open");
      if (n === seq.current) setPrs({ data, loading: false, error: null });
    } catch (e) {
      if (n === seq.current) setPrs((p) => ({ data: p.data, loading: false, error: toForgeError(e) }));
    }
  }, [targetUrl]);

  const loadIssues = useCallback(async () => {
    if (!targetUrl) return;
    setIssues((p) => ({ ...p, loading: true, error: null }));
    try {
      setIssues({ data: await forge.listIssues(targetUrl, "open"), loading: false, error: null });
    } catch (e) {
      setIssues((p) => ({ data: p.data, loading: false, error: toForgeError(e) }));
    }
  }, [targetUrl]);

  // A new target (repo opened, account connected): read its PRs once. No polling.
  useEffect(() => {
    setPrs(idle());
    setIssues(idle());
    setDetail(null);
    if (targetUrl) void loadPrs();
  }, [targetUrl, accountsGen]); // eslint-disable-line react-hooks/exhaustive-deps

  // Dev presets (mock bridge only).
  const demoDone = useRef(false);
  useEffect(() => {
    if (demoDone.current || !prs.data?.items.length) return;
    demoDone.current = true;
    if (isDemo("forge-detail", "prreview")) setDetail(prs.data.items[0].number);
  }, [prs.data]);
  useEffect(() => {
    if (isDemo("accounts")) openSettings("accounts");
  }, []);

  // ───────────── actions ─────────────

  const showError = useCallback((title: string, e: ForgeError) => {
    const needsAccount = e.code === "auth" || e.code === "noAccount" || e.code === "forbidden";
    hRef.current.setError({
      title,
      hint: errorLine(e),
      detail: e.detail ?? "",
      actions: needsAccount ? [{ label: t("계정 설정 열기"), run: () => openSettings("accounts") }] : undefined,
    });
  }, []);

  const askOpen = useCallback((url: string) => {
    if (!/^https?:\/\//i.test(url)) return;
    hRef.current.open((c) => (
      <ConfirmDialog
        title={t("브라우저에서 열기")}
        message={t("기본 브라우저로 {url:을} 엽니다.", { url })}
        confirmLabel={t("열기")}
        onConfirm={() => void openExternal(url).catch(() => notify(t("브라우저를 열지 못했습니다"), "error"))}
        onClose={c}
      />
    ));
  }, []);

  const checkout = useCallback(
    async (n: number) => {
      const host = hRef.current;
      if (!targetUrl) return;
      let plan;
      try {
        plan = await forge.checkoutPr(targetUrl, n, remotesIn);
        // Older backends answer without refspecs.
        plan = { ...plan, fetchRefspecs: plan.fetchRefspecs ?? [] };
      } catch (e) {
        return showError(t("{pr:을} 받지 못했습니다", { pr: prRef(kind, n) }), toForgeError(e));
      }
      // The PR head comes in through its own refspec (refs/remotes/<base>/pr/N): the local branch
      // is pr/N too, so its name doesn't pretend to be the author's branch.
      const name = localBranchName(plan.fetchRefspecs.length ? `pr/${n}` : plan.branch, n, host.local.map((b) => b.name));
      const p = plan;
      host.open((c) => (
        <ConfirmDialog
          title={t("{pr} 받기", { pr: prRef(kind, n) })}
          confirmLabel={t("받기")}
          message={
            <>
              {t("{pr:을} 받아 로컬 브랜치 {name:으로} 전환합니다.", { pr: prRef(kind, n), name })}
              {p.addRemote && <span className="dialog-note">{t("포크 저장소 {url:을} 원격 {remote:으로} 추가합니다.", { remote: p.addRemote.name, url: maskUrl(p.addRemote.url) })}</span>}
            </>
          }
          onConfirm={() =>
            void (async () => {
              const run = hRef.current.run;
              if (p.addRemote && !(await run({ type: "addRemote", name: p.addRemote.name, url: p.addRemote.url }, t("원격을 추가하지 못했습니다")))) return;
              let start = p.remoteBranch;
              // The forge's PR ref first; if the server refuses it, the source repository's branch.
              const fetched = await run({ type: "fetch", remote: p.remote, prune: false, refspecs: p.fetchRefspecs.length ? p.fetchRefspecs : undefined }, t("Fetch하지 못했습니다"), {
                label: "Fetch",
                onError: () => !!p.fallback,
              });
              if (!fetched) {
                const fb = p.fallback;
                if (!fb) return;
                if (fb.addRemote && !(await run({ type: "addRemote", name: fb.addRemote.name, url: fb.addRemote.url }, t("원격을 추가하지 못했습니다")))) return;
                if (!(await run({ type: "fetch", remote: fb.remote, prune: false }, t("Fetch하지 못했습니다"), { label: "Fetch" }))) return;
                // A real branch of the source repository: tracking it is right.
                start = fb.remoteBranch;
              } else if (p.fetchRefspecs.length) {
                // Start from the fetched commit itself: from `origin/pr/N` git would set an upstream
                // that doesn't exist on the remote (pull fails, push creates pr/N there).
                try {
                  const r = await call(hRef.current.sessionId, { type: "refs" }, "refs");
                  const sha = checkoutStart(p.remoteBranch, r.refs.remotes);
                  if (sha) start = sha;
                } catch {
                  /* keep the remote branch name */
                }
              }
              if (!(await run({ type: "createBranch", name, start, checkout: true }, t("브랜치를 만들지 못했습니다")))) return;
              setDetail(null);
              hRef.current.toast({ kind: "info", text: t("{name:으로} 전환했습니다", { name }), sub: prRef(kind, n) }, 4000);
            })()
          }
          onClose={c}
        />
      ));
    },
    [targetUrl, remotesIn, kind, showError],
  );

  /** Opens "PR 만들기" for a local branch (pushed first if it has no upstream). */
  const createFor = useCallback(
    async (branch: string) => {
      const host = hRef.current;
      if (!target || !targetUrl) return;
      const b = host.local.find((x) => x.name === branch);
      const remotes = host.remotes ?? [];
      const up = splitUpstream(b?.upstream, remotes.map((r) => r.name));
      if (!b || !up) {
        host.setError({
          title: t("{pr} 만들기", { pr: word }),
          hint: t("{name:을} 먼저 Push하세요. 원격에 있는 브랜치로만 만들 수 있습니다.", { name: branch }),
          detail: "",
          actions: b ? [{ label: "Push", run: () => void hRef.current.push(branch) }] : undefined,
        });
        return;
      }
      // Remotes on the same account are possible targets (a fork's upstream included).
      const sameAccount = found.filter((f) => f.accountId && f.accountId === target.accountId && f.repo);
      const targets: PrTarget[] = sameAccount.map((f) => ({
        name: f.name,
        url: f.url,
        repo: f.repo!,
        branches: (remotes.find((r) => r.name === f.name)?.branches ?? []).map((x) => x.name.slice(f.name.length + 1)).filter((x) => x && x !== "HEAD"),
      }));
      const headRemoteUrl = remotes.find((r) => r.name === up.remote)?.url ?? null;
      let title = branch;
      let body = "";
      try {
        const msg = (await call(host.sessionId, { type: "commitDetail", sha: b.sha }, "commitDetail")).detail.message;
        const [first, ...rest] = msg.split("\n");
        title = first.trim() || branch;
        body = rest.join("\n").trim();
      } catch {
        /* keep the branch name */
      }
      const initial = targets.find((x) => x.name === target.name) ?? targets[0];
      host.open((c) => (
        <CreatePrDialog
          kind={kind}
          headRemote={`${up.remote}/${up.branch}`}
          targets={targets}
          initialTarget={initial.name}
          initialBase={defaultBase(initial.branches, initial.name === up.remote ? up.branch : "")}
          initialTitle={title}
          initialBody={body}
          onSubmit={async (v) => {
            const pr = await forge.createPr({
              remoteUrl: v.target.url,
              headRemoteUrl: headRemoteUrl && headRemoteUrl !== v.target.url ? headRemoteUrl : null,
              head: up.branch,
              base: v.base,
              title: v.title,
              body: v.body,
              draft: v.draft,
            });
            hRef.current.toast(
              { kind: "info", text: t("{pr:을} 만들었습니다", { pr: prRef(kind, pr.number) }), sub: pr.title, action: v.target.url === targetUrl ? { label: t("보기"), run: () => setDetail(pr.number) } : undefined },
              6000,
            );
            void loadPrs();
          }}
          onClose={c}
        />
      ));
    },
    [target, targetUrl, found, kind, word, loadPrs],
  );

  // ───────────── what RepoView shows ─────────────

  const prMenu = useCallback(
    (e: React.MouseEvent, pr: PrSummary) =>
      hRef.current.menu.open(e, [
        { label: t("자세히 보기"), icon: <PanelRight size={13} />, onSelect: () => setDetail(pr.number) },
        ...(hRef.current.readOnly ? [] : [{ label: t("로컬 브랜치로 받기"), icon: <Download size={13} />, disabled: hRef.current.offline, onSelect: () => void checkout(pr.number) }]),
        { label: t("브라우저에서 열기"), icon: <ExternalLink size={13} />, disabled: !pr.webUrl, onSelect: () => pr.webUrl && askOpen(pr.webUrl) },
        { kind: "sep" },
        {
          label: t("주소 복사"),
          icon: <Copy size={13} />,
          disabled: !pr.webUrl,
          onSelect: () =>
            pr.webUrl &&
            void navigator.clipboard
              .writeText(pr.webUrl)
              .then(() => notify(t("{what:을} 복사했습니다", { what: t("주소") })))
              .catch(() => {}),
        },
      ]),
    [checkout, askOpen],
  );

  const headBranch = h.headBranch;
  const canCreate = !!headBranch && !h.offline && !h.readOnly;
  const section: ReactNode = useMemo(() => {
    if (!h.enabled || (!target && !hint)) return null;
    return (
      <ForgeSection
        key={target?.url ?? hint?.url}
        kind={kind}
        connectHint={!target}
        prs={prs}
        issues={issues}
        selected={detail}
        canCreate={canCreate}
        hideCreate={h.readOnly}
        createTip={headBranch ? t("연결이 끊겨 쓸 수 없습니다") : t("분리된 HEAD에서는 쓸 수 없습니다")}
        onRefresh={() => void loadPrs()}
        onOpen={setDetail}
        onMenu={prMenu}
        onCreate={() => headBranch && void createFor(headBranch)}
        onLoadIssues={() => void loadIssues()}
        onOpenIssue={(i) => i.webUrl && askOpen(i.webUrl)}
        onConnect={() => openSettings("accounts")}
      />
    );
  }, [h.enabled, h.readOnly, target, hint, kind, prs, issues, detail, canCreate, headBranch, loadPrs, prMenu, createFor, loadIssues, askOpen]);

  const overlay: ReactNode =
    detail !== null && targetUrl ? (
      <PrDetailView
        key={`${targetUrl}#${detail}`}
        kind={kind}
        remoteUrl={targetUrl}
        number={detail}
        canCheckout={!h.offline}
        hideCheckout={h.readOnly}
        readOnly={h.readOnly}
        checkoutTip={t("연결이 끊겨 쓸 수 없습니다")}
        onCheckout={(n) => void checkout(n)}
        onOpenUrl={askOpen}
        onClose={() => setDetail(null)}
      />
    ) : null;

  /** "PR 만들기…" for a local branch's context menu; nothing when no account serves the repo. */
  const branchItems = (b: Branch, remote: boolean): MenuItem[] =>
    target && !remote && !h.readOnly
      ? [
          { kind: "sep" },
          {
            label: t("{pr} 만들기…", { pr: word }),
            icon: <GitPullRequestCreate size={13} />,
            disabled: h.offline,
            onSelect: () => void createFor(b.name),
          },
        ]
      : [];

  /** After a successful Push: offer a PR for that branch (unless one is open for it). */
  const afterPush = (branch: string) => {
    if (!target || !branch || branch === "HEAD") return;
    const open = prs.data?.items.find((p) => p.head === branch);
    if (open) {
      void loadPrs();
      return;
    }
    hRef.current.toast({ kind: "info", text: t("Push했습니다"), sub: branch, action: { label: t("{pr} 만들기", { pr: word }), run: () => void createFor(branch) } }, 8000);
  };

  return { section, overlay, branchItems, afterPush, kind };
}
