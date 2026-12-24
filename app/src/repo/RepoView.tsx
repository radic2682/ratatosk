import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { setZoom, ZOOMS, zoomLabel } from "../ui/zoom";
import { graphThemeLabels, GRAPH_THEMES } from "../core/graphThemes";
import { getGraphTheme, setGraphTheme } from "../ui/graphTheme";
import { getGraphZoom, GRAPH_ZOOMS, setGraphZoom, stepGraphZoom } from "../ui/graphZoom";
import { GraphThemeSwatch } from "../ui/GraphThemeSwatch";
import { planSteps, type PlanRow } from "../core/rebase";
import { chipDrops, meldPlan, moveRange, refuseReason, reorderPlan, type ChipTarget, type DropPlan, type MoveRange } from "../core/dnd";
import { redoLabel, undoLabel } from "../core/undo";
import {
  ArrowDownToLine,
  ArrowRightLeft,
  ArrowUpFromLine,
  Bug,
  Check,
  Copy,
  Eye,
  EyeOff,
  FileDiff,
  FolderGit2,
  FolderOpen,
  GitBranchPlus,
  GitCommitHorizontal,
  GitCompare,
  GitMerge,
  History,
  Keyboard,
  Link,
  ListOrdered,
  Pencil,
  Plus,
  RotateCcw,
  SearchCode,
  Tag as TagIcon,
  Terminal,
  Trash2,
  TriangleAlert,
  Undo2,
} from "lucide-react";
import { bridge, call, isLocalTarget, toRpcError, type UpdateInfo } from "../bridge";
import type { BisectMarkKind, Branch, GraphOrder, GraphRow, MergeMode, PatchMode, PullMode, Remote, RepoInfo, Request, ResetMode, Stash, Tag, RpcError } from "../protocol";
import { changedCount, errorHint, isDivergentPull, isPushBehind, needsPrompt } from "../core/changes";
import { maskUrl, urlHasSecret } from "../core/text";
import { emptyContinue, isStaleStash, operationName, sshCommand } from "../core/commit";
import { PANEL_KEY, PANEL_MIN, SIDE_KEY, SIDE_MIN, paneWidths } from "../core/layout";
import { AUTO_FETCH_DEFAULT, AUTO_FETCH_KEY, readJson, updateRecentBranch, writeJson } from "../core/storage";
import { GRAPH_ORDERS, usePrefs } from "../core/prefs";
import { openDemo, openSettings, startTour } from "../app/appEvents";
import { orderLabels, orderTip, pullLabels } from "../app/settingsText";
import { demo, isDemo } from "../demo";
import { t } from "../i18n";
import type { Tab } from "../app/tabs";
import { useMenu, type MenuItem } from "../ui/Menu";
import { notify } from "../ui/notify";
import { ConfirmDialog, ErrorDialog } from "../ui/primitives";
import { Splitter } from "../ui/Splitter";
import type { ThemePref } from "../ui/theme";
import { cx, isEditable } from "../ui/util";
import { BranchDialog, OfflineBanner, StatusBar, Toasts } from "./bits";
import { ChangesPanel } from "./ChangesPanel";
import { CommitInfo } from "./CommitInfo";
import { ForcePushDialog, FormDialog, StashDialog, validators } from "./dialogs";
import { ViewBar } from "./ViewBar";
import { MergeDialog } from "./MergeDialog";
import { PatchDialog, type PatchFailure } from "./PatchDialog";
import { patchFiles } from "./patchFiles";
import { utf8Of } from "../core/patch";
import { DiffHost } from "./DiffView";
import { Graph } from "./Graph";
import type { GraphDnd } from "./useGraphDrag";
import { OpBanner } from "./OpBanner";
import { BisectBanner } from "./BisectBanner";
import { bisectPhase, bisectRefusal, bisectTags, blockedFiles } from "../core/bisect";
import type { Action } from "./Palette";
import { Sidebar } from "./Sidebar";
import type { Side } from "./SideView";
import type { ReflogActions } from "./ReflogView";
import type { CodeSearchApi } from "./CodeSearch";
import { SearchBox, Toolbar, type SearchHandle } from "./Toolbar";
import { useRepo } from "./useRepo";
import { agentlessTip, useExtras } from "./extras";
import { useForge } from "../forge/useForge";
import { forge, toForgeError } from "../forge/api";
import { errorLine } from "../forge/util";
import { isReadOnlyAction, readOnlyItems } from "../core/viewMode";
import { openExternal } from "../app/AppMenu";
import { useOverlap } from "./useOverlap";
import { OverlapChip } from "./OverlapChip";
import { openLaunchpad } from "../app/appEvents";

// Loaded on demand; prefetched when the browser is idle after a repo opens.
const loadPalette = () => import("./Palette");
const loadSide = () => import("./SideView");
const TerminalPanel = lazy(() => import("./TerminalPanel").then((m) => ({ default: m.TerminalPanel })));
const RebaseDialog = lazy(() => import("./RebaseDialog").then((m) => ({ default: m.RebaseDialog })));
const CommandPalette = lazy(() => loadPalette().then((m) => ({ default: m.CommandPalette })));
const ShortcutsDialog = lazy(() => loadPalette().then((m) => ({ default: m.ShortcutsDialog })));
const HistoryView = lazy(() => loadSide().then((m) => ({ default: m.HistoryView })));
const BlameView = lazy(() => loadSide().then((m) => ({ default: m.BlameView })));
const CompareView = lazy(() => loadSide().then((m) => ({ default: m.CompareView })));
const ReflogView = lazy(() => import("./ReflogView").then((m) => ({ default: m.ReflogView })));
export function prefetchRepoChunks() {
  const go = () => {
    void loadPalette();
    void loadSide();
    void import("./DiffOverlay");
    void import("../ui/syntaxLangs");
  };
  const ric = (window as unknown as { requestIdleCallback?: (f: () => void) => void }).requestIdleCallback;
  if (ric) ric(go);
  else setTimeout(go, 1500);
}


type Sel = { kind: "wip" } | { kind: "row"; index: number; sha: string | null } | { kind: "stash"; stash: Stash } | { kind: "commit"; sha: string };
type Dialog = (close: () => void) => ReactNode;

/** A function whose identity never changes but always calls the latest closure. */
function useStable<A extends unknown[], R>(fn: (...a: A) => R): (...a: A) => R {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback((...a: A) => ref.current(...a), []);
}

const PULL_LABEL = pullLabels;

export function RepoView({
  tab,
  info,
  active,
  titlebar,
  themePref,
  theme,
  onTheme,
  onUpdate,
  onReconnect,
  onOpenPicker,
  onDisconnected,
  onStalled,
  onOpenRepoTab,
  onCloneView,
}: {
  tab: Tab;
  info: RepoInfo;
  active: boolean;
  titlebar: ReactNode;
  themePref: ThemePref;
  theme: string;
  onTheme: (p: ThemePref) => void;
  onUpdate: (info: UpdateInfo) => void;
  onReconnect: () => void;
  onOpenPicker: () => void;
  onDisconnected: (detail: string) => void;
  /** The server stopped (or resumed) answering pings. */
  onStalled: (stalled: boolean) => void;
  /** Opens another repository on this host in a new tab (submodule, worktree). */
  onOpenRepoTab: (path: string) => void;
  /** A read-only view's Clone button: asks where to clone the repository it shows. */
  onCloneView?: () => void;
}) {
  const sessionId = tab.sessionId!;
  const target = tab.target ?? "";
  const offline = tab.conn !== "ready";
  /** A forge repository shown read-only ("그래프로 열기"): everything that writes is left out. */
  const view = tab.view;
  const ro = !!view;
  const api = useRepo(sessionId, info, !offline, onDisconnected, ro);
  const stalled = api.stalled && !offline;
  const stalledCb = useRef(onStalled);
  stalledCb.current = onStalled;
  useEffect(() => {
    stalledCb.current(stalled);
  }, [stalled]);
  const { status, refs } = api;
  const repoKey = `${target}:${info.root}`;
  // A read-only view has no work tree: it opens on the newest commit.
  const [sel, setSel] = useState<Sel>(ro ? { kind: "row", index: 0, sha: null } : { kind: "wip" });
  const [lastRow, setLastRow] = useState<Sel | null>(ro ? { kind: "row", index: 0, sha: null } : null);
  const [scrollTo, setScrollTo] = useState<{ index: number; nonce: number } | null>(null);
  const [paneW, setPaneW] = useState(900);
  const [dialog, setDialog] = useState<Dialog | null>(() => (isDemo("branch") ? (close: () => void) => <BranchDialog from="HEAD" onCreate={async () => true} onClose={close} /> : null));
  const [side, setSide] = useState<Side | null>(null);
  const [filter, setFilter] = useState<{ hidden: string[]; solo: string[] }>(() => readJson(`ratatosk.filter:${repoKey}`, { hidden: [], solo: [] }));
  // A repo's own Pull mode (toolbar menu) wins; otherwise 설정 → 기본 Pull 방식.
  const prefs = usePrefs();
  const [ownPull, setPullMode] = useState<PullMode | null>(() => readJson<PullMode | null>(`ratatosk.pull:${repoKey}`, null));
  const pullMode: PullMode = ownPull ?? prefs.defaultPull;
  // Same for the graph order (graph header menu per repo, 설정 → 그래프 for the rest).
  const [ownOrder, setOwnOrder] = useState<GraphOrder | null>(() => readJson<GraphOrder | null>(`ratatosk.order:${repoKey}`, null));
  const graphOrder: GraphOrder = ownOrder ?? prefs.graphOrder;
  /** What the server is using; older servers leave RepoInfo.order out and only do topo. */
  const sentOrder = useRef<GraphOrder>("topo");
  const orderSupported = info.order !== undefined;
  /** The built-in example repo: no server, so nothing that would leave the app. */
  const isExample = !!tab.demo;
  /** Connected without the server program (sh + git only): some features answer BadRequest. */
  const agentless = tab.hello?.serverVersion === "agentless";
  // An older server would silently do a plain merge for squash, so options follow Hello.features.
  const mergeModes = !!tab.hello?.features?.includes("mergeModes");
  const patchesOn = !!tab.hello?.features?.includes("patches");
  const oldServerTip = () => t("서버 프로그램을 업데이트하면 쓸 수 있습니다.");
  const [prune, setPrune] = useState(() => readJson<boolean>(`ratatosk.prune:${repoKey}`, false));
  // Built-in terminal under the graph: mounted on first open, then only hidden so shells survive.
  const [term, setTerm] = useState<{ open: boolean; mounted: boolean; nonce: number }>({ open: false, mounted: false, nonce: 0 });
  const [termH, setTermH] = useState(() => readJson<number>("ratatosk.termH", 240));
  const toggleTerm = useStable(() => setTerm((s) => ({ open: !s.open, mounted: true, nonce: s.nonce + 1 })));
  /** A command typed in the palette, waiting for the terminal panel to take it. */
  const [termRun, setTermRun] = useState<{ line: string; nonce: number } | null>(null);
  const termRunSeq = useRef(0);
  const runInTerminal = useStable((line: string) => {
    setTermRun({ line, nonce: ++termRunSeq.current });
    setTerm((s) => ({ open: true, mounted: true, nonce: s.nonce + 1 }));
  });
  /** Asks the changes panel to open the merge editor on a path (conflict banner). */
  const [mergeReq, setMergeReq] = useState<{ path: string; nonce: number } | null>(null);
  /** A message for the commit box after Ctrl+Z undid a commit. */
  const [restoreMsg, setRestoreMsg] = useState<{ message: string; nonce: number } | null>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<SearchHandle>(null);
  const demoDone = useRef(false);
  const menu = useMenu();
  /** Context menus of the repo screen: a read-only view keeps the items marked `read`. */
  const rmenu = {
    open: (e: Parameters<typeof menu.open>[0], items: MenuItem[]) => menu.open(e, ro ? readOnlyItems(items) : items),
    openAt: (el: HTMLElement, items: MenuItem[]) => menu.openAt(el, ro ? readOnlyItems(items) : items),
  };

  const changeCount = status ? changedCount(status.staged, status.unstaged) : 0;
  const conflicts = status?.unstaged.filter((f) => f.kind === "conflicted").length ?? 0;
  const firstTextConflict = status?.unstaged.find((f) => f.kind === "conflicted" && f.added !== null)?.path ?? null;
  const hasWip = changeCount > 0;
  const wipOff = hasWip ? 1 : 0;
  const selectedDisplay = sel.kind === "row" ? sel.index + wipOff : sel.kind === "wip" && hasWip ? 0 : null;
  const selSha = sel.kind === "row" ? sel.sha ?? api.get(sel.index)?.sha ?? null : null;
  const headBranch = status?.branch !== undefined ? status.branch : api.info.headBranch;
  /** The branch HEAD was last on in this tab: the way back from a detached HEAD. */
  const lastBranch = useRef<string | null>(null);
  if (headBranch) lastBranch.current = headBranch;
  // The viewed stash as it is listed now (its index moves); once popped or dropped, leave the view.
  const viewedStash = sel.kind === "stash" ? refs?.stashes.find((s) => s.sha === sel.stash.sha) : undefined;
  useEffect(() => {
    if (sel.kind === "stash" && refs && !viewedStash) setSel({ kind: "wip" });
  }, [sel, refs, viewedStash]);
  // Bare repository: no work tree, so no staging, commits or work-tree actions.
  const bare = !!api.info.bare;
  const close = useCallback(() => setDialog(null), []);
  const open = (d: Dialog) => setDialog(() => d);

  useLayoutEffect(() => {
    const el = paneRef.current;
    const main = mainRef.current;
    if (!el || !main) return;
    const ro = new ResizeObserver(() => {
      setPaneW(el.clientWidth);
      setMainW(main.clientWidth);
    });
    ro.observe(el);
    ro.observe(main);
    setGraphHost(el);
    return () => ro.disconnect();
  }, []);

  // Pane widths: dragged values are remembered; small windows get smaller defaults.
  const [mainW, setMainW] = useState(1440);
  const [graphHost, setGraphHost] = useState<HTMLElement | null>(null);
  const [sideW, setSideW] = useState(() => readJson<number | null>(SIDE_KEY, null));
  const [panelW, setPanelW] = useState(() => readJson<number | null>(PANEL_KEY, null));
  // Same formula as the opening placeholder (core/layout.ts), so a tab never jumps on hand-off.
  const { side: sideNow, panel: panelNow, sideMax, panelMax } = paneWidths(mainW, sideW, panelW);

  useEffect(() => prefetchRepoChunks(), []);

  // Keep the recent-repos entry's branch current.
  useEffect(() => {
    if (!ro && target && refs) updateRecentBranch(target, info.root, headBranch ?? null);
  }, [ro, target, info.root, headBranch, refs]);

  // Re-apply a saved hide/solo filter when the repo opens.
  useEffect(() => {
    if (filter.hidden.length || filter.solo.length) void api.run({ type: "setGraphFilter", hidden: filter.hidden, solo: filter.solo }, t("그래프 필터를 바꾸지 못했습니다"));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Ask the server for the chosen order on open and whenever it changes (menu or 설정).
  useEffect(() => {
    sentOrder.current = info.order ?? "topo";
  }, [info]);
  useEffect(() => {
    if (!orderSupported || graphOrder === sentOrder.current) return;
    const prev = sentOrder.current;
    sentOrder.current = graphOrder;
    void api.run({ type: "setGraphOrder", order: graphOrder }, t("그래프 순서를 바꾸지 못했습니다")).then((ok) => {
      if (!ok) sentOrder.current = prev;
    });
  }, [graphOrder, info, orderSupported]); // eslint-disable-line react-hooks/exhaustive-deps

  const selectRow = useCallback(
    (index: number, scroll: boolean, sha: string | null = null) => {
      const s: Sel = { kind: "row", index, sha };
      setSel(s);
      setLastRow(s);
      if (scroll) setScrollTo({ index: index + wipOff, nonce: Date.now() });
    },
    [wipOff],
  );

  const onSelect = useCallback(
    (d: number) => {
      if (d < wipOff) setSel({ kind: "wip" });
      else selectRow(d - wipOff, false);
    },
    [wipOff, selectRow],
  );

  // Resolve the sha once the row is loaded so selection survives graph reloads.
  useEffect(() => {
    if (sel.kind === "row" && !sel.sha) {
      const sha = api.get(sel.index)?.sha;
      if (!sha) return;
      const named = (cur: Sel | null) => (cur?.kind === "row" && cur.index === sel.index && !cur.sha ? { ...cur, sha } : cur);
      setSel((cur) => named(cur) ?? cur);
      setLastRow(named);
    }
  }, [api.version, sel]); // eslint-disable-line react-hooks/exhaustive-deps

  // After RefsChanged, find the selected commit again (new commits shift rows).
  // M4: apply only if the selection is still that commit and this is the latest request.
  const refind = useRef(0);
  useEffect(() => {
    if (api.gen === 0 || sel.kind !== "row" || !sel.sha) return;
    const sha = sel.sha;
    const n = ++refind.current;
    void api.findRow(sha).then((row) => {
      if (n !== refind.current) return;
      setSel((cur) => {
        if (cur.kind !== "row" || cur.sha !== sha) return cur;
        if (row === null) return { kind: "wip" };
        // The graph keeps the view on this row itself (Graph.tsx), so no scroll request here.
        return row === cur.index ? cur : { kind: "row", index: row, sha };
      });
    });
  }, [api.gen]); // eslint-disable-line react-hooks/exhaustive-deps

  const jumpToSha = useStable(async (sha: string) => {
    setSide(null);
    const row = await api.findRow(sha);
    if (row === null) api.toast({ kind: "info", text: t("그래프에 없는 커밋입니다"), sub: sha.slice(0, 7) });
    else selectRow(row, true, sha);
  });

  // The 커밋 정보 tab: back to the last picked commit, wherever its row is now.
  // A reflog pick: the commit's detail, and the graph goes to it when it is there. The view over
  // the graph stays open; a commit no ref holds has no row, only its detail.
  const showSeq = useRef(0);
  const showCommit = useStable(async (sha: string) => {
    const n = ++showSeq.current;
    const row = await api.findRow(sha).catch(() => null);
    if (n !== showSeq.current) return;
    if (row === null) setSel({ kind: "commit", sha });
    else selectRow(row, true, sha);
  });

  const openLastRow = useStable(async () => {
    if (lastRow?.kind !== "row") return;
    const sha = lastRow.sha;
    if (!sha || offline) return setSel(lastRow);
    const from = sel;
    const row = await api.findRow(sha);
    if (row !== null) return setSel((cur) => (cur === from ? { kind: "row", index: row, sha } : cur));
    api.toast({ kind: "info", text: t("그래프에 없는 커밋입니다"), sub: sha.slice(0, 7) });
    setLastRow(null);
  });

  // ───────────── actions ─────────────

  const run = api.run;
  const shortOf = (sha: string) => sha.slice(0, 7);

  // A read-only view fetches by running the backend's clone-or-fetch of its bare copy again (with the
  // account's token), then has the server rebuild the graph from the new refs.
  const [viewBusy, setViewBusy] = useState(false);
  const viewBusyRef = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const viewFetch = useStable(async (quiet = false): Promise<boolean> => {
    if (!view || viewBusyRef.current) return false;
    viewBusyRef.current = true;
    setViewBusy(true);
    try {
      await forge.openView(view.accountId, view.repo.fullName);
      lastFetchAt.current = Date.now();
      // The server's watcher usually notices the new refs; this makes sure it does.
      await call(sessionId, { type: "setGraphFilter", hidden: filter.hidden, solo: filter.solo }, "done");
      void api.refreshRefs();
      return true;
    } catch (e) {
      const err = toForgeError(e);
      if (err.code === "cancelled" || !mounted.current) return false;
      if (quiet) api.toast({ kind: "error", text: t("자동 Fetch하지 못했습니다"), sub: errorLine(err) }, 8000);
      else api.setError({ title: t("Fetch하지 못했습니다"), hint: errorLine(err), detail: err.detail ?? "" });
      return false;
    } finally {
      viewBusyRef.current = false;
      if (mounted.current) setViewBusy(false);
    }
  });

  const fetchNow = (remote: string | null = null) =>
    (ro ? viewFetch() : run({ type: "fetch", remote, prune }, t("Fetch하지 못했습니다"), { label: "Fetch" })).then((ok) => {
      if (ok) lastFetchAt.current = Date.now();
      // Early conflict warning: compare again with the branches the fetch brought in.
      if (ok && !ro) void api.refreshRefs().then(overlap.refreshSoon);
      return ok;
    });
  const pullNow = (mode = pullMode): Promise<boolean> =>
    run({ type: "pull", mode }, t("Pull하지 못했습니다"), {
      label: "Pull",
      onError: (err) => {
        // git >= 2.27 with no pull.rebase/pull.ff config refuses divergent branches: offer both ways.
        if (!isDivergentPull(err.message) && !/Not possible to fast-forward/.test(err.message)) return false;
        api.setError({
          title: t("Pull하지 못했습니다"),
          hint: errorHint(err.code, err.message),
          detail: err.message,
          actions: [
            { label: t("Merge로 Pull"), run: () => void pullNow("merge") },
            { label: t("Rebase로 Pull"), run: () => void pullNow("rebase") },
          ],
        });
        return true;
      },
    });
  /** Pushes the current branch, or `branch` (another local branch) when given. */
  const pushNow = (force = false, branch: string | null = null, tags = false) => {
    const other = branch !== null && branch !== headBranch ? branch : null;
    const upstream = other ? refs?.local.find((b) => b.name === other)?.upstream : status?.upstream;
    const name = other ?? headBranch ?? "HEAD";
    const pushed = run({ type: "push", force, setUpstream: !upstream, tags, branch: other }, force ? t("강제 Push하지 못했습니다") : t("Push하지 못했습니다"), {
      label: "Push",
      onError: (err) => {
        // Rejected as non-fast-forward: offer --force-with-lease with a warning.
        if (force || !isPushBehind(err.message)) return false;
        api.setError({
          title: t("Push하지 못했습니다"),
          hint: t("원격에 새 커밋이 있습니다. 먼저 Pull하세요."),
          detail: err.message,
          actions: [
            ...(other ? [] : [{ label: t("Pull"), primary: true, run: () => void pullNow() }]),
            { label: t("강제 Push…"), danger: true, quiet: true, run: () => open((c) => <ForcePushDialog branch={name} onConfirm={() => void pushNow(true, other, tags)} onClose={c} />) },
          ],
        });
        return true;
      },
    });
    void pushed.then((ok) => ok && !force && forgeUi.afterPush(name));
    return pushed;
  };
  /** Remote that owns a remote-tracking branch (remote names may contain "/"). */
  const remoteOf = (b: Branch) => refs?.remotes.find((r) => r.branches.some((x) => x.name === b.name))?.name ?? null;

  // ───────────── forge: pull/merge requests, issues (src/forge) ─────────────
  // Opt-in: idle until an account serves this repo's remote; never for the example repo.
  // ───────────── early conflict warning (repo/useOverlap) ─────────────
  // Server Compare requests only; runs after open, after each Fetch and on demand.
  const overlap = useOverlap({
    sessionId,
    refs,
    status,
    headSha: api.info.headSha,
    upstream: status?.upstream ?? null,
    loadedRows: api.loadedRows,
    enabled: !offline && !bare && !ro,
  });
  // ───────────── end early conflict warning ─────────────

  const forgeUi = useForge({
    enabled: !isExample,
    readOnly: ro,
    offline,
    sessionId,
    remotes: refs?.remotes ?? null,
    local: refs?.local ?? [],
    headBranch: headBranch ?? null,
    run,
    open,
    toast: api.toast,
    setError: api.setError,
    menu,
    push: (b) => (b === headBranch ? pushNow() : pushNow(false, b)),
  });
  // ───────────── end forge ─────────────

  const op = (kind: "fetch" | "pull" | "push") => void (kind === "fetch" ? fetchNow() : kind === "pull" ? pullNow() : pushNow());

  const askCheckout = useStable((name: string, remote: boolean) => {
    // A read-only view cannot switch: picking a branch goes to its newest commit.
    if (ro) {
      const sha = refs?.local.find((b) => b.name === name)?.sha ?? refs?.remotes.flatMap((r) => r.branches).find((b) => b.name === name)?.sha;
      if (sha) void jumpToSha(sha);
      return;
    }
    open((c) => (
      <ConfirmDialog
        title={t("브랜치 전환")}
        confirmLabel={t("전환")}
        message={
          <>
            {remote
              ? t("{remote:을} 받아 {local} 브랜치로 전환합니다.", { remote: name, local: name.replace(/^[^/]+\//, "") })
              : t("{name:으로} 전환합니다.", { name })}
            {hasWip && <span className="dialog-note">{t("바뀐 파일 {n}개는 그대로 따라갑니다.", { n: changeCount })}</span>}
          </>
        }
        onConfirm={() => void run({ type: "checkout", branch: name }, t("전환하지 못했습니다"))}
        onClose={c}
      />
    ));
  });

  const checkoutDetached = (rev: string, label: string) =>
    open((c) => (
      <ConfirmDialog
        title={t("커밋으로 전환")}
        confirmLabel={t("전환")}
        message={
          <>
            {t("{label:으로} 전환합니다. 브랜치가 아닌 커밋을 가리키는 분리된 HEAD가 됩니다.", { label })}
            <span className="dialog-note">{t("여기서 커밋하려면 먼저 브랜치를 만드세요.")}</span>
          </>
        }
        onConfirm={() => void run({ type: "checkout", branch: rev }, t("전환하지 못했습니다"))}
        onClose={c}
      />
    ));

  const newBranch = useStable((start: string | null = null) =>
    open((c) => (
      <BranchDialog
        from={start ? t("커밋 {sha}", { sha: shortOf(start) }) : headBranch ?? `HEAD ${api.info.headSha?.slice(0, 7) ?? ""}`}
        onCreate={(name, co) => run({ type: "createBranch", name, start, checkout: co }, t("브랜치를 만들지 못했습니다"))}
        onClose={c}
      />
    )),
  );

  const newTag = (targetSha: string) =>
    open((c) => (
      <FormDialog
        title={t("태그 만들기")}
        note={t("커밋 {sha}에 태그를 붙입니다. 메시지를 적으면 주석 태그가 됩니다.", { sha: shortOf(targetSha) })}
        fields={[
          { key: "name", label: t("이름"), placeholder: "v1.2.0", validate: validators.refName, mono: true },
          { key: "message", label: t("메시지 (선택)"), multiline: true, optional: true },
        ]}
        checks={[{ key: "push", label: t("만들고 바로 Push") }]}
        confirmLabel={t("만들기")}
        onSubmit={async (v, f) => {
          const ok = await run({ type: "createTag", name: v.name, target: targetSha, message: v.message || null }, t("태그를 만들지 못했습니다"));
          if (ok && f.push) void run({ type: "pushTag", name: v.name, remote: null }, t("태그를 Push하지 못했습니다"), { label: "Push" });
          return ok;
        }}
        onClose={c}
      />
    ));

  /** One line under each Reset item of a menu. */
  const resetHint = (mode: ResetMode) =>
    mode === "soft" ? t("커밋만 풀고 변경은 스테이징된 채로 둡니다") : mode === "mixed" ? t("커밋을 풀고 변경은 작업 폴더에 둡니다") : t("커밋과 변경을 모두 버립니다");

  const askReset = (rev: string, label: string, mode: ResetMode) => {
    const what: Record<ResetMode, string> = {
      soft: t("그 뒤 커밋의 변경은 스테이징된 채로 남습니다."),
      mixed: t("그 뒤 커밋의 변경은 스테이징 안 된 채로 남습니다."),
      hard: t("그 뒤 커밋과 추적하는 파일의 변경을 모두 버립니다. 스테이징하지 않은 새 파일은 남습니다. 되돌릴 수 없습니다."),
    };
    open((c) => (
      <ConfirmDialog
        title={t("{mode} Reset", { mode: mode === "soft" ? "Soft" : mode === "mixed" ? "Mixed" : "Hard" })}
        danger={mode === "hard"}
        confirmLabel={t("Reset")}
        message={
          <>
            {t("{branch:을} {label:으로} 옮깁니다.", { branch: headBranch ?? "HEAD", label })}
            <span className="dialog-note">{what[mode]}</span>
          </>
        }
        onConfirm={() => void run({ type: "reset", target: rev, mode }, t("Reset하지 못했습니다"))}
        onClose={c}
      />
    ));
  };

  const askConfirm = (title: string, message: ReactNode, label: string, req: Request, fail: string, danger = false, runLabel?: string) =>
    open((c) => <ConfirmDialog title={title} danger={danger} confirmLabel={label} message={message} onConfirm={() => void run(req, fail, runLabel ? { label: runLabel } : {})} onClose={c} />);

  const setGraphFilter = (next: { hidden: string[]; solo: string[] }) => {
    setFilter(next);
    writeJson(`ratatosk.filter:${repoKey}`, next);
    void run({ type: "setGraphFilter", hidden: next.hidden, solo: next.solo }, t("그래프 필터를 바꾸지 못했습니다"));
  };
  const clearFilter = useStable(() => setGraphFilter({ hidden: [], solo: [] }));

  const deleteBranch = (name: string) =>
    open((c) => (
      <FormDialog
        title={t("브랜치 지우기")}
        note={t("{name} 브랜치를 지웁니다.", { name })}
        fields={[]}
        checks={[{ key: "force", label: t("Merge하지 않은 커밋이 있어도 지우기"), hint: t("다른 브랜치에 없는 커밋은 찾기 어려워집니다.") }]}
        confirmLabel={t("지우기")}
        danger
        onSubmit={(_, f) =>
          run({ type: "deleteBranch", name, force: !!f.force }, t("브랜치를 지우지 못했습니다"), {
            onError: (err) => {
              if (f.force || !/not fully merged/.test(err.message)) return false;
              // The error dialog takes over; leave no stale form behind it.
              c();
              api.setError({
                title: t("브랜치를 지우지 못했습니다"),
                hint: t("{name}에는 다른 곳에 Merge하지 않은 커밋이 있습니다.", { name }),
                detail: err.message,
                actions: [{ label: t("그래도 지우기"), danger: true, run: () => void run({ type: "deleteBranch", name, force: true }, t("브랜치를 지우지 못했습니다")) }],
              });
              return true;
            },
          })
        }
        onClose={c}
      />
    ));

  const renameBranch = (from: string) =>
    open((c) => (
      <FormDialog
        title={t("브랜치 이름 바꾸기")}
        fields={[{ key: "to", label: t("새 이름"), initial: from, validate: validators.refName, mono: true }]}
        confirmLabel={t("바꾸기")}
        onSubmit={(v) => (v.to === from ? Promise.resolve(true) : run({ type: "renameBranch", from, to: v.to }, t("이름을 바꾸지 못했습니다")))}
        onClose={c}
      />
    ));

  const remoteForm = (mode: "add" | "rename" | "url", r?: Remote) =>
    open((c) => (
      <FormDialog
        title={mode === "add" ? t("원격 추가") : mode === "rename" ? t("원격 이름 바꾸기") : t("원격 주소 바꾸기")}
        fields={
          mode === "add"
            ? [
                { key: "name", label: t("이름"), placeholder: "upstream", validate: validators.refName, mono: true },
                { key: "url", label: t("주소"), placeholder: "git@git.example.com:team/repo.git", mono: true },
              ]
            : mode === "rename"
              ? [{ key: "name", label: t("새 이름"), initial: r?.name, validate: validators.refName, mono: true }]
              : [{ key: "url", label: t("주소"), initial: urlHasSecret(r?.url) ? "" : (r?.url ?? ""), placeholder: r?.url ? maskUrl(r.url) : undefined, mono: true }]
        }
        confirmLabel={mode === "add" ? t("추가") : t("바꾸기")}
        onSubmit={(v) =>
          mode === "add"
            ? run({ type: "addRemote", name: v.name, url: v.url }, t("원격을 추가하지 못했습니다"))
            : mode === "rename"
              ? run({ type: "renameRemote", from: r!.name, to: v.name }, t("원격 이름을 바꾸지 못했습니다"))
              : run({ type: "setRemoteUrl", name: r!.name, url: v.url }, t("원격 주소를 바꾸지 못했습니다"))
        }
        onClose={c}
      />
    ));
  const addRemote = useStable(() => remoteForm("add"));

  const stashReq = (kind: "apply" | "pop" | "drop", s: Stash): Request =>
    kind === "apply" ? { type: "stashApply", index: s.index, sha: s.sha } : kind === "pop" ? { type: "stashPop", index: s.index, sha: s.sha } : { type: "stashDrop", index: s.index, sha: s.sha };
  // L4: send the stash sha; if the list moved, refresh and say so.
  const stashRun = (kind: "apply" | "pop" | "drop", s: Stash) =>
    run(stashReq(kind, s), kind === "drop" ? t("Stash를 지우지 못했습니다") : t("Stash를 되살리지 못했습니다"), {
      onError: (err) => {
        if (isStaleStash(err)) {
          api.toast({ kind: "info", text: t("Stash 목록이 바뀌었습니다. 다시 고르세요.") });
          return true;
        }
        if (err.code !== "conflict" || kind === "drop") return false;
        // Applied with conflicts: the files now hold conflict markers and git keeps the stash.
        api.setError({
          title: t("Stash를 적용하다 충돌이 났습니다"),
          hint: kind === "pop" ? t("충돌 파일을 고친 뒤 스테이징하세요. Stash는 지우지 않고 남겨 두었습니다.") : t("충돌 파일을 고친 뒤 스테이징하세요."),
          detail: err.message,
        });
        return true;
      },
    });
  const onStash = useStable((action: "apply" | "pop" | "drop" | "view", s: Stash) => {
    if (action === "view") return setSel({ kind: "stash", stash: s });
    if (action === "drop")
      open((c) => (
        <ConfirmDialog title={t("Stash 지우기")} danger confirmLabel={t("지우기")} message={t("{name:을} 지웁니다. 되돌릴 수 없습니다.", { name: s.message })} onConfirm={() => void stashRun("drop", s)} onClose={c} />
      ));
    else void stashRun(action, s);
  });
  const clearStashes = useStable(() =>
    askConfirm(t("Stash 모두 지우기"), t("Stash {n}개를 모두 지웁니다. 되돌릴 수 없습니다.", { n: refs?.stashes.length ?? 0 }), t("모두 지우기"), { type: "stashClear" }, t("Stash를 지우지 못했습니다"), true),
  );
  const openStashDialog = () =>
    status &&
    open((c) => (
      <StashDialog
        files={[...status.unstaged, ...status.staged.filter((f) => !status.unstaged.some((u) => u.path === f.path))]}
        onSubmit={(message, paths, untracked) => run({ type: "stashSave", message, includeUntracked: untracked, paths }, t("Stash하지 못했습니다"))}
        onClose={c}
      />
    ));

  const opAction = (a: "continue" | "skip" | "abort") => {
    const opName = operationName(status?.operation ?? "");
    if (a === "abort" && status?.squash)
      askConfirm(t("Squash Merge 중단"), t("Squash Merge로 들어온 변경을 버립니다. 그 뒤에 스테이징한 변경도 함께 버립니다."), t("중단"), { type: "operation", action: "abort" }, t("중단하지 못했습니다"), true);
    else if (a === "abort")
      askConfirm(t("{op} 중단", { op: opName }), t("{op:을} 시작하기 전 상태로 돌아갑니다. 지금까지 푼 충돌도 버립니다.", { op: opName }), t("중단"), { type: "operation", action: "abort" }, t("중단하지 못했습니다"), true);
    else
      void run({ type: "operation", action: a }, a === "continue" ? t("계속하지 못했습니다") : t("건너뛰지 못했습니다"), {
        onError: (err) => {
          // Resolving every file to the current side leaves nothing to commit; git refuses to
          // continue (it would be an empty commit). Say so and offer Skip instead of "fix conflicts".
          if (a !== "continue" || !emptyContinue(status)) return false;
          api.setError({
            title: t("계속하지 못했습니다"),
            hint: t("충돌을 푼 결과 바뀐 내용이 없어 커밋할 것이 없습니다. 이 커밋은 건너뛰세요."),
            detail: err.message,
            actions: [{ label: t("건너뛰기"), run: () => void run({ type: "operation", action: "skip" }, t("건너뛰지 못했습니다")) }],
          });
          return true;
        },
      });
  };

  // ───────────── bisect ─────────────

  const bisect = status?.bisect ?? null;
  const bisectMarks = useMemo(() => bisectTags(bisect), [bisect]);
  // Bring the commit to test (or the answer) into view, without changing the selection.
  const bisectAt = ro ? null : (bisect?.firstBad ?? bisect?.current ?? null);
  useEffect(() => {
    if (!bisectAt) return;
    let on = true;
    void api.findRow(bisectAt).then((row) => {
      if (on && row !== null) setScrollTo({ index: row + wipOff, nonce: Date.now() });
    });
    return () => {
      on = false;
    };
  }, [bisectAt, api.gen]); // eslint-disable-line react-hooks/exhaustive-deps
  const bisectCandidates = useMemo(() => (bisect?.candidates ? new Set(bisect.candidates) : undefined), [bisect]);
  // A checkout a file was in the way of: the banner names it until HEAD moves.
  const [bisectBlock, setBisectBlock] = useState<string[] | null>(null);
  useEffect(() => setBisectBlock(null), [bisect?.current, !bisect]); // eslint-disable-line react-hooks/exhaustive-deps
  const bisectRun = (req: Request, fail: string) =>
    void run(req, fail, {
      onError: (err) => {
        // Git recorded the mark but could not check the next commit out (a start is rolled back instead).
        const files = req.type === "bisectMark" || req.type === "bisectNext" ? blockedFiles(err.message) : null;
        if (files && bisect) {
          setBisectBlock(files);
          return true;
        }
        const why = bisectRefusal(err.message);
        if (!why) return false;
        api.setError({
          title: fail,
          hint: why === "dirty" ? t("커밋하지 않은 변경이 있습니다. 먼저 커밋하거나 Stash하세요.") : t("좋은 커밋은 나쁜 커밋보다 먼저 만든 것이어야 합니다."),
          detail: err.message,
          actions: why === "dirty" ? [{ label: t("Stash…"), run: () => openStashDialog() }] : undefined,
        });
        return true;
      },
    });
  const bisectStart = (bad: string | null, good: string[]) => bisectRun({ type: "bisectStart", bad, good }, t("Bisect를 시작하지 못했습니다"));
  const bisectMark = (mark: BisectMarkKind, sha: string | null = null) => bisectRun({ type: "bisectMark", mark, sha }, t("Bisect 표시를 남기지 못했습니다"));
  const bisectEnd = () => {
    const req: Request = { type: "bisectReset" };
    const fail = t("Bisect를 끝내지 못했습니다");
    // Nothing is lost once the answer is on screen.
    if (bisect && (bisectPhase(bisect) === "found" || bisectPhase(bisect) === "unsure")) bisectRun(req, fail);
    else askConfirm(t("Bisect 끝내기"), t("시작하기 전 브랜치로 돌아갑니다. 지금까지 표시한 내용은 지웁니다."), t("끝내기"), req, fail);
  };
  const bisectItems = (sha: string): MenuItem[] => {
    if (bisect)
      return [
        { label: t("Bisect: 이 커밋은 좋음"), icon: <SearchCode size={13} />, disabled: offline, onSelect: () => bisectMark("good", sha) },
        { label: t("Bisect: 이 커밋은 나쁨"), icon: <SearchCode size={13} />, disabled: offline, onSelect: () => bisectMark("bad", sha) },
        { label: t("Bisect: 이 커밋은 건너뛰기"), icon: <SearchCode size={13} />, disabled: offline, onSelect: () => bisectMark("skip", sha) },
      ];
    return [
      {
        kind: "sub",
        label: t("Bisect 시작"),
        icon: <SearchCode size={13} />,
        disabled: bare || offline || !!status?.operation,
        tip: status?.operation ? t("진행 중인 작업을 먼저 끝내세요.") : undefined,
        items: [
          { label: t("여기가 나쁨 (버그 있음)"), icon: <Bug size={13} />, onSelect: () => bisectStart(sha, []) },
          { label: t("여기가 좋음 (버그 없음)"), icon: <Check size={13} />, onSelect: () => bisectStart(null, [sha]) },
        ],
      },
    ];
  };

  const copy = (text: string, what: string) =>
    void navigator.clipboard
      .writeText(text)
      .then(() => notify(t("{what:을} 복사했습니다", { what })))
      .catch(() => {});

  // Submodules, worktrees and gitflow (sidebar sections and menus).
  const extras = useExtras({
    sessionId,
    api,
    info,
    refs,
    // A read-only view has no worktrees or gitflow to read.
    offline: offline || ro,
    agentless,
    open,
    openMenu: (e, items) => menu.open(e, items),
    openMenuAt: (el, items) => menu.openAt(el, items),
    copy,
    onOpenRepoTab,
  });

  // ───────────── interactive rebase ─────────────

  const startRebase = async (onto: string, rows: PlanRow[], keepMerges = false): Promise<RpcError | null> => {
    let failed: RpcError | null = null;
    const ok = await run({ type: "rebaseInteractive", onto, steps: planSteps(rows), keepMerges }, t("커밋 정리를 하지 못했습니다"), {
      label: t("커밋 정리"),
      onError: (err) => {
        failed = err;
        return true;
      },
    });
    if (ok) {
      api.toast({ kind: "info", text: t("커밋을 정리했습니다"), sub: t("되돌리려면 Ctrl+Z") }, 5000);
      return null;
    }
    if (failed && (failed as RpcError).code === "conflict") {
      // A conflict leaves the rebase in progress: the operation banner takes over.
      try {
        const st = await call(sessionId, { type: "status" }, "status");
        if (st.status.operation) {
          api.toast({ kind: "info", text: t("충돌이 있어 멈췄습니다"), sub: t("충돌을 푼 뒤 위의 계속을 누르세요. 남은 메시지는 그대로 적용됩니다.") }, 8000);
          return null;
        }
      } catch {
        /* fall through: show the error in the dialog */
      }
    }
    return failed;
  };
  const openRebase = (onto: string, ontoLabel: string) =>
    open((c) => <RebaseDialog sessionId={sessionId} onto={onto} ontoLabel={ontoLabel} start={startRebase} onClose={c} />);

  // ───────────── merge options ─────────────

  const runMerge = async (branch: string, mode: MergeMode, checkout: string | null) => {
    if (checkout && !(await run({ type: "checkout", branch: checkout }, t("전환하지 못했습니다")))) return;
    const req: Request = mode === "default" ? { type: "merge", branch } : { type: "merge", branch, mode };
    const ok = await run(req, t("Merge하지 못했습니다"), {
      label: "Merge",
      onError: (err) => {
        // A squash that stopped leaves the conflicted files in the change list; no operation to show.
        if (mode === "squash" && err.code === "conflict") setSel({ kind: "wip" });
        if (mode !== "ffOnly" || !/fast-forward/i.test(err.message)) return false;
        api.setError({
          title: t("Merge하지 못했습니다"),
          hint: t("Fast-forward할 수 없습니다. Merge 커밋이 필요합니다."),
          detail: err.message,
          actions: [{ label: t("Merge 커밋 만들기"), primary: true, run: () => void runMerge(branch, "noFf", null) }],
        });
        return true;
      },
    });
    if (!ok || mode !== "squash") return;
    setSel({ kind: "wip" });
    const now = await call(sessionId, { type: "status" }, "status").catch(() => null);
    if (now)
      api.toast(
        { kind: "info", text: now.status.squash ? t("Squash한 변경을 스테이징했습니다. 확인하고 커밋하세요.") : t("이미 모두 들어 있어 합칠 것이 없습니다.") },
        6000,
      );
  };
  /** `checkout`: the branch to merge into when it is not the current one. */
  const askMerge = useStable((source: string, checkout: string | null = null) =>
    open((c) => <MergeDialog source={source} into={checkout ?? headBranch ?? "HEAD"} checkout={!!checkout} supported={mergeModes} onMerge={(mode) => void runMerge(source, mode, checkout)} onClose={c} />),
  );

  // ───────────── patches ─────────────

  const exportPatch = async (shas: string[], base: string | null, how: "save" | "copy") => {
    try {
      const p = await call(sessionId, { type: "formatPatch", shas, base }, "patch");
      if (how === "copy") {
        const text = utf8Of(p.data);
        if (text === null) api.toast({ kind: "info", text: t("UTF-8이 아니라 복사할 수 없습니다. 파일로 저장하세요.") });
        else copy(text, t("패치"));
        return;
      }
      const where = await patchFiles.save(p.name, p.data);
      if (where) api.toast({ kind: "info", text: t("패치를 저장했습니다"), sub: where });
    } catch (e) {
      const err = toRpcError(e);
      const empty = /no commits to export/.test(err.message);
      api.setError({ title: t("패치를 만들지 못했습니다"), hint: empty ? t("내보낼 커밋이 없습니다.") : errorHint(err.code, err.message), detail: err.message });
    }
  };
  const applyFailure = (err: RpcError): PatchFailure => {
    const hint = /staged changes/.test(err.message)
      ? t("스테이징된 변경이 있습니다. 먼저 커밋하거나 Stash하세요.")
      : /is in progress/.test(err.message)
        ? t("진행 중인 작업을 먼저 끝내세요.")
        : /larger than/.test(err.message)
          ? t("패치가 20MB보다 큽니다.")
          : /not mail format/.test(err.message)
            ? t("커밋 정보가 없는 diff입니다. 파일만 바꾸기를 고르세요.")
            : /does not apply|patch failed/.test(err.message)
              ? t("패치가 지금 파일과 맞지 않아 아무것도 바꾸지 않았습니다.")
              : /corrupt patch|No valid patches/.test(err.message)
                ? t("패치 형식이 아닙니다.")
                : errorHint(err.code, err.message);
    return { text: hint, detail: err.message };
  };
  const applyPatch = async (data: string, mode: PatchMode): Promise<PatchFailure | null> => {
    let failure: PatchFailure | null = null;
    const ok = await run({ type: "applyPatch", data, mode }, t("패치를 적용하지 못했습니다"), {
      onError: (err) => {
        if (err.code === "conflict") {
          // `git am` stopped: the banner over the graph takes it from here.
          api.setError({ title: t("패치를 적용하다 멈췄습니다"), hint: t("충돌을 풀고 계속하거나, 건너뛰거나, 중단하세요."), detail: err.message });
        } else failure = applyFailure(err);
        return true;
      },
    });
    if (ok) {
      api.toast({ kind: "info", text: t("패치를 적용했습니다") });
      if (mode === "apply") setSel({ kind: "wip" });
    }
    return failure;
  };
  const openPatchDialog = useStable((initialText: string = "") => open((c) => <PatchDialog initialText={initialText} apply={applyPatch} onClose={c} />));
  const applyPatchOff = bare || offline || !patchesOn || !!status?.operation;
  const applyPatchItem = (): MenuItem => ({
    label: t("패치 적용…"),
    icon: <FileDiff size={13} />,
    disabled: applyPatchOff,
    tip: !patchesOn ? oldServerTip() : status?.operation ? t("진행 중인 작업을 먼저 끝내세요.") : undefined,
    onSelect: () => openPatchDialog(),
  });

  // ───────────── drag and drop in the graph ─────────────

  const dndRange = useMemo(
    () => (headBranch && api.headRow !== null ? moveRange((d) => (d < wipOff ? undefined : api.get(d - wipOff)), api.headRow + wipOff, status?.upstream ? (status.ahead ?? 0) : null) : null),
    [headBranch, api.headRow, api.version, wipOff, status?.upstream, status?.ahead], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const dndRefuse = useStable((d: number): string | null => {
    if (d < wipOff) return t("작업 중인 변경은 옮길 수 없습니다.");
    const row = api.get(d - wipOff);
    if (!row) return null;
    const why = refuseReason(dndRange, d, row);
    if (!why) {
      if (offline || bare) return t("지금은 커밋을 옮길 수 없습니다.");
      if (agentless) return agentlessTip();
      if (status?.operation) return t("진행 중인 작업을 먼저 끝내세요.");
      if (hasWip) return t("바뀐 파일을 먼저 커밋하거나 Stash하세요.");
      return null;
    }
    if (why === "merge") return t("Merge 커밋은 옮길 수 없습니다.");
    if (why === "pushed") return t("Push한 커밋은 옮길 수 없습니다.");
    return headBranch ? t("{branch}의 Push하지 않은 커밋끼리만 옮길 수 있습니다.", { branch: headBranch }) : t("분리된 HEAD에서는 쓸 수 없습니다");
  });
  /** A drop has no dialog left to show why git refused, so it goes in the error dialog. */
  const rebaseDrop = async (onto: string, rows: PlanRow[]) => {
    const err = await startRebase(onto, rows);
    if (err && err.code !== "cancelled") api.setError({ title: t("커밋 정리를 하지 못했습니다"), hint: errorHint(err.code, err.message), detail: err.message });
  };
  const planOf = (range: MoveRange, plan: DropPlan): PlanRow[] =>
    plan.steps.map((s) => {
      const row = api.get(range.start + range.shas.indexOf(s.sha) - wipOff)!;
      return { sha: row.sha, short: row.short, summary: row.summary, author: row.author, time: row.time, merge: false, action: s.action, message: "" } as PlanRow;
    });
  const dndMove = useStable((from: number, to: number) => {
    const range = dndRange;
    const plan = range && reorderPlan(range, from, to);
    if (!range || !plan) return;
    const rows = planOf(range, plan);
    const moved = range.shas[from];
    open((c) => (
      <ConfirmDialog
        title={t("커밋 순서 바꾸기")}
        confirmLabel={t("커밋 {n}개 순서 바꾸기", { n: plan.count })}
        message={
          <>
            {t("이 순서로 다시 쌓습니다. 커밋 SHA가 바뀌고, Ctrl+Z로 되돌릴 수 있습니다.")}
            <ol className="reorder-list">
              {rows
                .slice()
                .reverse()
                .map((r) => (
                  <li key={r.sha} className={cx(r.sha === moved && "moved")}>
                    <span className="mono">{r.short}</span>
                    <span className="reorder-t">{r.summary}</span>
                  </li>
                ))}
            </ol>
          </>
        }
        onConfirm={() => void rebaseDrop(plan.onto, rows)}
        onClose={c}
      />
    ));
  });
  const dndMeld = useStable((from: number, into: number, at: { x: number; y: number }) => {
    const range = dndRange;
    if (!range) return;
    const src = api.get(range.start + from - wipOff);
    const dst = api.get(range.start + into - wipOff);
    if (!src || !dst) return;
    const go = (action: "squash" | "fixup") => {
      const plan = meldPlan(range, from, into, action);
      if (plan) void rebaseDrop(plan.onto, planOf(range, plan));
    };
    menu.open({ clientX: at.x, clientY: at.y }, [
      { kind: "header", label: t("{src:을} {dst}에", { src: src.short, dst: dst.short }) },
      { label: t("합치기 (squash)"), tip: t("두 커밋의 메시지를 이어 붙입니다."), icon: <GitMerge size={13} />, onSelect: () => go("squash") },
      { label: t("흡수 (fixup)"), tip: t("{sha}의 메시지만 남깁니다.", { sha: dst.short }), icon: <GitMerge size={13} />, onSelect: () => go("fixup") },
    ]);
  });
  const switchThen = async (branch: string | null, req: Request, fail: string, label: string) => {
    if (branch && !(await run({ type: "checkout", branch }, t("전환하지 못했습니다")))) return;
    void run(req, fail, { label });
  };
  const dndChip = useStable((source: { name: string; sha: string }, target: ChipTarget, at: { x: number; y: number }) => {
    const drops = chipDrops(source.name, source.sha, headBranch ?? null, target);
    if (!drops.length) return;
    const busy = offline || bare;
    const items: MenuItem[] = drops.map((dr): MenuItem => {
      if (dr.kind === "merge")
        return {
          label: t("{a:을} {b}에 Merge", { a: dr.source, b: dr.into }),
          icon: <GitMerge size={13} />,
          disabled: busy,
          tip: dr.checkout ? t("{b:으로} 전환한 뒤 Merge합니다.", { b: dr.into }) : undefined,
          onSelect: () => askMerge(dr.source, dr.checkout ? dr.into : null),
        };
      if (dr.kind === "rebase")
        return {
          label: t("{a:을} {b} 위로 Rebase", { a: dr.source, b: dr.onto }),
          icon: <ListOrdered size={13} />,
          disabled: busy,
          tip: dr.checkout ? t("{a:으로} 전환한 뒤 Rebase합니다.", { a: dr.source }) : undefined,
          onSelect: () =>
            open((c) => (
              <ConfirmDialog
                title="Rebase"
                confirmLabel="Rebase"
                message={
                  dr.checkout
                    ? t("{a:으로} 전환하고 그 커밋을 {b} 위로 다시 쌓습니다. 커밋 SHA가 바뀝니다.", { a: dr.source, b: dr.onto })
                    : t("{cur}의 커밋을 {name} 위로 다시 쌓습니다. 커밋 SHA가 바뀝니다.", { cur: dr.source, name: dr.onto })
                }
                onConfirm={() => void switchThen(dr.checkout ? dr.source : null, { type: "rebase", onto: dr.onto }, t("Rebase하지 못했습니다"), "Rebase")}
                onClose={c}
              />
            )),
        };
      if (dr.kind === "reset") {
        const short = shortOf(dr.sha);
        return {
          label: t("{a:을} 여기로 Reset…", { a: dr.branch }),
          icon: <RotateCcw size={13} />,
          disabled: busy || dr.disabled,
          tip: dr.disabled ? t("현재 브랜치만 Reset할 수 있습니다.") : undefined,
          onSelect: () =>
            menu.open({ clientX: at.x, clientY: at.y }, [
              { kind: "header", label: t("{branch:을} 여기로 Reset", { branch: dr.branch }) },
              { label: "Soft", icon: <RotateCcw size={13} />, hint: resetHint("soft"), onSelect: () => askReset(dr.sha, short, "soft") },
              { label: "Mixed", icon: <RotateCcw size={13} />, hint: resetHint("mixed"), onSelect: () => askReset(dr.sha, short, "mixed") },
              { label: "Hard", icon: <RotateCcw size={13} />, danger: true, hint: resetHint("hard"), onSelect: () => askReset(dr.sha, short, "hard") },
            ]),
        };
      }
      return { label: t("여기서 브랜치 만들기…"), icon: <GitBranchPlus size={13} />, disabled: offline, onSelect: () => newBranch(dr.sha) };
    });
    menu.open({ clientX: at.x, clientY: at.y }, items);
  });
  const graphDnd = useMemo<GraphDnd>(
    () => ({ range: dndRange, headBranch: headBranch ?? null, refuse: dndRefuse, onChipDrop: dndChip, onMove: dndMove, onMeld: dndMeld }),
    [dndRange, headBranch, dndRefuse, dndChip, dndMove, dndMeld],
  );

  // ───────────── undo / redo ─────────────

  const doUndo = useStable(async (redo: boolean) => {
    const e = redo ? api.undo.redo : api.undo.undo;
    if (ro || !e || e.blocked || offline || api.busy) return;
    const label = redo ? redoLabel(e) : undoLabel(e);
    // Undoing a commit puts its message back into an empty commit box, like the box's own undo.
    let message: string | null = null;
    if (!redo && e.kind === "commit" && api.info.headSha) {
      try {
        message = (await call(sessionId, { type: "commitDetail", sha: api.info.headSha }, "commitDetail")).detail.message;
      } catch {
        message = null;
      }
    }
    const ok = await run({ type: redo ? "redo" : "undo", id: e.id }, redo ? t("다시 실행하지 못했습니다") : t("되돌리지 못했습니다"), {
      onError: (err) => {
        if (err.code !== "conflict") return false;
        api.setError({ title: redo ? t("다시 실행하지 못했습니다") : t("되돌리지 못했습니다"), hint: t("그 뒤에 저장소가 바뀌었습니다. 바뀐 내용을 정리한 뒤 다시 시도하세요."), detail: err.message });
        void api.refreshUndo();
        return true;
      },
    });
    if (!ok) return;
    if (message) setRestoreMsg({ message, nonce: Date.now() });
    api.toast(
      {
        kind: "info",
        text: redo ? t("다시 실행했습니다") : t("되돌렸습니다"),
        sub: label,
        // Right after an undo, its redo is the one we just made.
        action: redo ? undefined : { label: t("다시 실행"), run: () => void doUndo(true) },
      },
      6000,
    );
  });
  const undoBtn = { label: api.undo.undo ? undoLabel(api.undo.undo) : null, blocked: api.undo.undo?.blocked ?? null, onClick: () => void doUndo(false) };
  const redoBtn = { label: api.undo.redo ? redoLabel(api.undo.redo) : null, blocked: api.undo.redo?.blocked ?? null, onClick: () => void doUndo(true) };

  // ───────────── menus ─────────────

  const rowMenu = useStable((e: { clientX: number; clientY: number; preventDefault?: () => void }, d: number) => {
    if (d < wipOff) {
      rmenu.open(e, [
        { label: t("Stash…"), icon: <ArrowDownToLine size={13} />, disabled: bare || offline || !hasWip, onSelect: openStashDialog },
        { label: t("작업 중인 변경 보기"), onSelect: () => setSel({ kind: "wip" }) },
      ]);
      return;
    }
    const row: GraphRow | undefined = api.get(d - wipOff);
    if (!row) return;
    const isHead = row.sha === api.info.headSha;
    const other = sel.kind === "row" && selSha && selSha !== row.sha ? selSha : null;
    const localHere = row.refs.filter((r) => r.kind === "local" || r.kind === "head").map((r) => r.name);
    const items: MenuItem[] = [
      ...localHere.filter((n) => n !== headBranch).map((n) => ({ label: t("{name:으로} 전환", { name: n }), icon: <ArrowRightLeft size={13} />, disabled: bare || offline, onSelect: () => askCheckout(n, false) })),
      { label: t("이 커밋으로 전환 (분리된 HEAD)"), icon: <GitCommitHorizontal size={13} />, disabled: bare || offline || isHead, onSelect: () => checkoutDetached(row.sha, row.short) },
      { kind: "sep" },
      { label: t("여기서 브랜치 만들기…"), icon: <GitBranchPlus size={13} />, disabled: offline, onSelect: () => newBranch(row.sha) },
      { label: t("여기에 태그 붙이기…"), icon: <TagIcon size={13} />, disabled: offline, onSelect: () => newTag(row.sha) },
      { kind: "sep" },
      { label: t("Cherry-pick"), icon: <GitMerge size={13} />, disabled: bare || offline || isHead || !headBranch, tip: !headBranch ? t("분리된 HEAD에서는 쓸 수 없습니다") : undefined, onSelect: () => void run({ type: "cherryPick", sha: row.sha }, t("Cherry-pick하지 못했습니다")) },
      {
        label: t("Revert"),
        icon: <Undo2 size={13} />,
        hint: t("변경을 거꾸로 적용한 새 커밋을 만듭니다"),
        disabled: bare || offline || row.parents.length > 1,
        tip: row.parents.length > 1 ? t("Merge 커밋은 되돌릴 수 없습니다") : undefined,
        onSelect: () => askConfirm(t("Revert"), t("{sha}의 변경을 거꾸로 적용한 새 커밋을 만듭니다.", { sha: row.short }), t("Revert"), { type: "revert", sha: row.sha }, t("Revert하지 못했습니다")),
      },
      {
        label: t("여기서부터 커밋 정리(interactive rebase)…"),
        icon: <ListOrdered size={13} />,
        disabled: offline || isHead || !headBranch || bare || agentless,
        tip: agentless ? agentlessTip() : !headBranch ? t("분리된 HEAD에서는 쓸 수 없습니다") : isHead ? t("HEAD 뒤의 커밋을 고르세요") : undefined,
        onSelect: () => openRebase(row.sha, row.short),
      },
      {
        kind: "sub",
        label: t("{branch:을} 여기로 Reset", { branch: headBranch ?? "HEAD" }),
        icon: <RotateCcw size={13} />,
        disabled: bare || offline || isHead,
        items: [
          { label: "Soft", icon: <RotateCcw size={13} />, hint: resetHint("soft"), onSelect: () => askReset(row.sha, row.short, "soft") },
          { label: "Mixed", icon: <RotateCcw size={13} />, hint: resetHint("mixed"), onSelect: () => askReset(row.sha, row.short, "mixed") },
          { label: "Hard", icon: <RotateCcw size={13} />, danger: true, hint: resetHint("hard"), onSelect: () => askReset(row.sha, row.short, "hard") },
        ],
      },
      { kind: "sep" },
      ...bisectItems(row.sha),
      { kind: "sep" },
      ...(["save", "copy"] as const).map((how): MenuItem => ({
        label: how === "save" ? t("패치로 저장…") : t("패치 복사"),
        icon: how === "save" ? <FileDiff size={13} /> : <Copy size={13} />,
        read: true,
        disabled: offline || !patchesOn || row.parents.length > 1,
        tip: !patchesOn ? oldServerTip() : row.parents.length > 1 ? t("Merge 커밋은 패치로 만들 수 없습니다.") : undefined,
        onSelect: () => void exportPatch([row.sha], null, how),
      })),
      { kind: "sep" },
      { label: t("작업 폴더와 비교"), icon: <GitCompare size={13} />, onSelect: () => setSide({ kind: "compare", from: row.sha, to: null, fromLabel: row.short, toLabel: t("작업 폴더") }) },
      {
        label: other ? t("고른 커밋 {sha}와 비교", { sha: shortOf(other) }) : t("고른 커밋과 비교"),
        read: true,
        icon: <GitCompare size={13} />,
        disabled: !other,
        tip: other ? undefined : t("먼저 다른 커밋을 고르세요"),
        onSelect: () => other && setSide({ kind: "compare", from: other, to: row.sha, fromLabel: shortOf(other), toLabel: row.short }),
      },
      { kind: "sep" },
      ...(isHead ? [{ label: t("Reflog 보기 (잃어버린 커밋 찾기)"), icon: <History size={13} />, disabled: offline, onSelect: () => openReflog(null) }] : []),
      { label: t("SHA 복사"), icon: <Copy size={13} />, read: true, onSelect: () => copy(row.sha, "SHA") },
      { label: t("메시지 복사"), icon: <Copy size={13} />, read: true, onSelect: () => copy(row.summary, t("메시지")) },
    ];
    rmenu.open(e, items);
  });

  const branchMenu = useStable((e: React.MouseEvent, b: Branch, remote: boolean) => {
    const short = remote ? b.name.replace(/^[^/]+\//, "") : b.name;
    const hidden = filter.hidden.includes(b.name);
    const soloed = filter.solo.includes(b.name);
    const isCur = !remote && b.isHead;
    const rebaseItem: MenuItem = {
      label: t("현재 브랜치를 이 위로 Rebase"),
      icon: <GitMerge size={13} />,
      disabled: bare || offline || isCur || !headBranch,
      onSelect: () => askConfirm(t("Rebase"), t("{cur}의 커밋을 {name} 위로 다시 쌓습니다. 커밋 SHA가 바뀝니다.", { cur: headBranch ?? "", name: b.name }), "Rebase", { type: "rebase", onto: b.name }, t("Rebase하지 못했습니다"), false, "Rebase"),
    };
    const items: MenuItem[] = remote
      ? [
          { label: t("{name:으로} 받아서 전환", { name: short }), icon: <ArrowRightLeft size={13} />, disabled: bare || offline, onSelect: () => askCheckout(b.name, true) },
          { label: t("현재 브랜치에 Merge"), icon: <GitMerge size={13} />, disabled: bare || offline || !headBranch, onSelect: () => askMerge(b.name) },
          rebaseItem,
          {
            label: t("원격에서 지우기…"),
            icon: <Trash2 size={13} />,
            danger: true,
            disabled: offline || !remoteOf(b),
            onSelect: () => {
              const r = remoteOf(b);
              if (!r) return;
              const name = b.name.slice(r.length + 1);
              askConfirm(
                t("원격 브랜치 지우기"),
                t("{name} 브랜치를 {remote}에서 지웁니다. 다른 사람이 받은 커밋은 남습니다.", { name, remote: r }),
                t("지우기"),
                { type: "deleteRemoteBranch", remote: r, name },
                t("원격 브랜치를 지우지 못했습니다"),
                true,
                "Push",
              );
            },
          },
        ]
      : [
          { label: t("전환"), icon: <ArrowRightLeft size={13} />, disabled: bare || offline || isCur, onSelect: () => askCheckout(b.name, false) },
          { label: t("현재 브랜치에 Merge"), icon: <GitMerge size={13} />, disabled: bare || offline || isCur || !headBranch, onSelect: () => askMerge(b.name) },
          rebaseItem,
          {
            label: t("여기서부터 커밋 정리(interactive rebase)…"),
            icon: <ListOrdered size={13} />,
            disabled: offline || isCur || !headBranch || bare || agentless,
            tip: agentless ? agentlessTip() : undefined,
            onSelect: () => openRebase(b.name, b.name),
          },
          { kind: "sep" },
          {
            label: t("Push"),
            icon: <ArrowUpFromLine size={13} />,
            disabled: offline || !(refs?.remotes.length ?? 0),
            onSelect: () => void (isCur ? pushNow() : pushNow(false, b.name)),
          },
          {
            label: t("추적 브랜치 정하고 Push"),
            icon: <Link size={13} />,
            disabled: offline || !!b.upstream || !(refs?.remotes.length ?? 0),
            tip: b.upstream ? t("이미 {up:을} 추적합니다", { up: b.upstream }) : undefined,
            onSelect: () => void run({ type: "push", force: false, setUpstream: true, branch: isCur ? null : b.name }, t("Push하지 못했습니다"), { label: "Push" }),
          },
          { kind: "sep" },
          { label: t("이름 바꾸기…"), icon: <Pencil size={13} />, disabled: offline, onSelect: () => renameBranch(b.name) },
          { label: t("지우기…"), icon: <Trash2 size={13} />, danger: true, disabled: offline || isCur, tip: isCur ? t("현재 브랜치는 지울 수 없습니다") : undefined, onSelect: () => deleteBranch(b.name) },
        ];
    if (!remote) items.push({ label: t("이 브랜치의 Reflog"), icon: <History size={13} />, disabled: offline, onSelect: () => openReflog(b.name) });
    if (!isCur && headBranch)
      items.push({
        label: t("{cur}에 없는 커밋을 패치로 저장…", { cur: headBranch }),
        icon: <FileDiff size={13} />,
        read: true,
        disabled: offline || !patchesOn,
        tip: patchesOn ? undefined : oldServerTip(),
        onSelect: () => void exportPatch([b.name], "HEAD", "save"),
      });
    items.push(...forgeUi.branchItems(b, remote));
    items.push({ kind: "sep" });
    items.push({
      label: hidden ? t("그래프에 다시 보이기") : t("그래프에서 숨기기"),
      icon: hidden ? <Eye size={13} /> : <EyeOff size={13} />,
      read: true,
      disabled: offline,
      onSelect: () => setGraphFilter({ solo: filter.solo.filter((n) => n !== b.name), hidden: hidden ? filter.hidden.filter((n) => n !== b.name) : [...filter.hidden, b.name] }),
    });
    items.push({
      label: soloed ? t("이 브랜치만 보기 끄기") : t("이 브랜치만 보기"),
      icon: <Eye size={13} />,
      read: true,
      disabled: offline,
      onSelect: () => setGraphFilter({ hidden: [], solo: soloed ? filter.solo.filter((n) => n !== b.name) : [...filter.solo, b.name] }),
    });
    items.push({ kind: "sep" }, { label: t("이름 복사"), icon: <Copy size={13} />, read: true, onSelect: () => copy(b.name, t("이름")) });
    rmenu.open(e, items);
  });

  /** The sidebar's detached-HEAD row: what the graph offers on the HEAD row and applies there. */
  const headMenu = useStable((e: React.MouseEvent, sha: string) =>
    rmenu.open(e, [
      ...(refs?.local ?? [])
        .filter((b) => b.sha === sha)
        .flatMap((b, i, all): MenuItem[] => [
          { label: t("{name:으로} 전환", { name: b.name }), icon: <ArrowRightLeft size={13} />, disabled: bare || offline, onSelect: () => askCheckout(b.name, false) },
          ...(i === all.length - 1 ? [{ kind: "sep" as const }] : []),
        ]),
      { label: t("여기서 브랜치 만들기…"), icon: <GitBranchPlus size={13} />, disabled: offline, onSelect: () => newBranch(sha) },
      { label: t("여기에 태그 붙이기…"), icon: <TagIcon size={13} />, disabled: offline, onSelect: () => newTag(sha) },
      { kind: "sep" },
      ...bisectItems(sha),
      { kind: "sep" },
      { label: t("작업 폴더와 비교"), icon: <GitCompare size={13} />, disabled: bare, onSelect: () => setSide({ kind: "compare", from: sha, to: null, fromLabel: shortOf(sha), toLabel: t("작업 폴더") }) },
      { label: t("Reflog 보기 (잃어버린 커밋 찾기)"), icon: <History size={13} />, disabled: offline, onSelect: () => openReflog(null) },
      { label: t("SHA 복사"), icon: <Copy size={13} />, read: true, onSelect: () => copy(sha, "SHA") },
    ]),
  );

  const tagMenu = useStable((e: React.MouseEvent, tag: Tag) =>
    rmenu.open(e, [
      { label: t("이 태그로 전환 (분리된 HEAD)"), icon: <ArrowRightLeft size={13} />, disabled: bare || offline, onSelect: () => checkoutDetached(tag.name, tag.name) },
      { label: t("Push"), icon: <ArrowUpFromLine size={13} />, disabled: offline, onSelect: () => void run({ type: "pushTag", name: tag.name, remote: null }, t("태그를 Push하지 못했습니다"), { label: "Push" }) },
      { kind: "sep" },
      {
        label: t("지우기…"),
        icon: <Trash2 size={13} />,
        danger: true,
        disabled: offline,
        onSelect: () =>
          askConfirm(
            t("태그 지우기"),
            <>
              {t("{name} 태그를 이 저장소에서 지웁니다.", { name: tag.name })}
              {(refs?.remotes.length ?? 0) > 0 && <span className="dialog-note">{t("이미 Push한 태그라면 원격에는 남습니다. 원격에서도 지우려면 원격에서 지우기를 쓰세요.")}</span>}
            </>,
            t("지우기"),
            { type: "deleteTag", name: tag.name },
            t("태그를 지우지 못했습니다"),
            true,
          ),
      },
      {
        label: t("원격에서 지우기…"),
        icon: <Trash2 size={13} />,
        danger: true,
        disabled: offline,
        onSelect: () => askConfirm(t("원격 태그 지우기"), t("{name} 태그를 원격에서 지웁니다. 다른 사람이 받은 태그는 남습니다.", { name: tag.name }), t("지우기"), { type: "pushTag", name: tag.name, remote: null, delete: true }, t("원격 태그를 지우지 못했습니다"), true, "Push"),
      },
      { kind: "sep" },
      { label: t("이름 복사"), icon: <Copy size={13} />, read: true, onSelect: () => copy(tag.name, t("이름")) },
    ]),
  );

  const stashMenu = useStable((e: React.MouseEvent, s: Stash) =>
    menu.open(e, [
      { label: t("내용 보기"), onSelect: () => setSel({ kind: "stash", stash: s }) },
      { kind: "sep" },
      { label: t("적용하고 Stash는 남기기"), disabled: bare || offline, onSelect: () => void stashRun("apply", s) },
      { label: t("Pop: 적용하고 지우기"), disabled: bare || offline, onSelect: () => void stashRun("pop", s) },
      { label: t("지우기…"), danger: true, disabled: offline, onSelect: () => onStash("drop", s) },
    ]),
  );

  const remoteMenu = useStable((e: React.MouseEvent, r: Remote) =>
    rmenu.open(e, [
      { label: t("이 원격 Fetch"), icon: <ArrowDownToLine size={13} />, disabled: offline, onSelect: () => void fetchNow(r.name) },
      { kind: "sep" },
      { label: t("이름 바꾸기…"), icon: <Pencil size={13} />, disabled: offline, onSelect: () => remoteForm("rename", r) },
      { label: t("주소 바꾸기…"), icon: <Link size={13} />, disabled: offline, onSelect: () => remoteForm("url", r) },
      {
        label: t("주소 복사"),
        icon: <Copy size={13} />,
        read: true,
        disabled: !r.url,
        // A token in the URL never reaches the clipboard.
        tip: urlHasSecret(r.url) ? t("주소에 든 비밀번호나 토큰은 빼고 복사합니다") : undefined,
        onSelect: () => r.url && copy(maskUrl(r.url), t("주소")),
      },
      { kind: "sep" },
      { label: t("지우기…"), icon: <Trash2 size={13} />, danger: true, disabled: offline, onSelect: () => askConfirm(t("원격 지우기"), t("{name} 원격과 그 원격 브랜치 정보를 이 저장소에서 지웁니다. 서버의 저장소는 그대로입니다.", { name: r.name }), t("지우기"), { type: "removeRemote", name: r.name }, t("원격을 지우지 못했습니다"), true) },
    ]),
  );

  const openVscode = () =>
    void bridge
      .openInVscode(target, info.root)
      .then(() => notify(t("VS Code를 여는 중입니다")))
      .catch((e) =>
        notify(
          (isLocalTarget(target) ? t("VS Code를 열지 못했습니다. VS Code가 설치되어 있는지 확인하세요.") : t("VS Code를 열지 못했습니다. Remote - SSH 확장이 있는지 확인하세요.")) + (e?.message ? ` (${e.message})` : ""),
          "error",
        ),
      );

  // On this computer there is no ssh command to copy; the folder path is what one wants.
  const copyShellLabel = isLocalTarget(target) ? t("폴더 경로 복사") : t("ssh 명령 복사");
  const copyShell = () => (isLocalTarget(target) ? copy(info.root, t("경로")) : copy(sshCommand(target, info.root), t("ssh 명령")));

  const repoMenu = useStable((el: HTMLElement) =>
    rmenu.openAt(el, [
      { label: t("다른 저장소 열기"), icon: <FolderOpen size={13} />, read: true, disabled: offline, onSelect: onOpenPicker },
      { label: t("VS Code로 열기"), icon: <Terminal size={13} />, disabled: isExample, tip: isExample ? t("예제 저장소에서는 쓸 수 없습니다") : undefined, onSelect: openVscode },
      { label: copyShellLabel, icon: <Copy size={13} />, disabled: isExample, tip: isExample ? t("예제 저장소에서는 쓸 수 없습니다") : undefined, onSelect: copyShell },
      { kind: "sep" },
      { label: t("Reflog 보기 (잃어버린 커밋 찾기)"), icon: <History size={13} />, disabled: offline, onSelect: () => openReflog(null) },
      { label: t("원격 추가…"), icon: <Plus size={13} />, disabled: offline, onSelect: () => remoteForm("add") },
      applyPatchItem(),
      { label: t("숨긴 브랜치 모두 보이기"), icon: <Eye size={13} />, read: true, disabled: !filter.hidden.length && !filter.solo.length, onSelect: clearFilter },
      { kind: "sep" },
      { kind: "header", label: "Gitflow" },
      ...extras.flowItems(),
      { kind: "sep" },
      { label: t("명령 찾기"), kbd: "Ctrl P", read: true, onSelect: openPalette },
      { label: t("단축키"), icon: <Keyboard size={13} />, kbd: "Ctrl /", read: true, onSelect: () => open((c) => <ShortcutsDialog onClose={c} />) },
    ]),
  );

  const orderMenu = (el: HTMLElement) => {
    const labels = orderLabels();
    menu.openAt(el, [
      { kind: "header", label: t("그래프 순서") },
      ...GRAPH_ORDERS.map((o) => ({
        label: labels[o],
        checked: graphOrder === o,
        disabled: !orderSupported && o !== "topo",
        tip: orderSupported ? orderTip(o) : t("서버 프로그램을 업데이트하면 고를 수 있습니다."),
        onSelect: () => {
          setOwnOrder(o);
          writeJson(`ratatosk.order:${repoKey}`, o);
        },
      })),
      { kind: "sep" },
      {
        kind: "sub",
        label: t("테마"),
        read: true,
        items: GRAPH_THEMES.map((id) => ({ label: graphThemeLabels()[id], swatch: <GraphThemeSwatch id={id} />, checked: getGraphTheme() === id, read: true, onSelect: () => setGraphTheme(id) })),
      },
      {
        kind: "sub",
        label: t("크기"),
        tip: t("Ctrl을 누른 채 휠을 돌려도 바뀝니다."),
        read: true,
        items: GRAPH_ZOOMS.map((z) => ({ label: zoomLabel(z), checked: getGraphZoom() === z, read: true, onSelect: () => setGraphZoom(z) })),
      },
    ]);
  };

  const pullMenu = (el: HTMLElement) => {
    const labels = PULL_LABEL();
    menu.openAt(el, [
      { kind: "header", label: t("Pull 방식") },
      ...(["default", "fastForwardOnly", "merge", "rebase"] as PullMode[]).map((m) => ({
        label: labels[m],
        checked: pullMode === m,
        onSelect: () => {
          setPullMode(m);
          writeJson(`ratatosk.pull:${repoKey}`, m);
        },
      })),
      { kind: "sep" },
      { label: t("이 방식으로 지금 Pull"), icon: <ArrowDownToLine size={13} />, onSelect: () => void pullNow() },
    ]);
  };

  const pushMenu = (el: HTMLElement) =>
    menu.openAt(el, [
      { label: t("Push"), icon: <ArrowUpFromLine size={13} />, onSelect: () => void pushNow() },
      { label: t("태그도 함께 Push"), icon: <TagIcon size={13} />, tip: t("올리는 커밋에 붙은 주석 태그를 함께 올립니다"), onSelect: () => void pushNow(false, null, true) },
      { kind: "sep" },
      { label: t("강제 Push…"), icon: <TriangleAlert size={13} />, danger: true, onSelect: () => open((c) => <ForcePushDialog branch={headBranch ?? "HEAD"} onConfirm={() => void pushNow(true)} onClose={c} />) },
    ]);

  const fetchMenu = (el: HTMLElement) =>
    menu.openAt(el, [
      { label: t("모든 원격 Fetch"), icon: <ArrowDownToLine size={13} />, onSelect: () => void fetchNow(null) },
      ...(refs?.remotes ?? []).map((r) => ({ label: t("{name}만 Fetch", { name: r.name }), onSelect: () => void fetchNow(r.name) })),
      { kind: "sep" },
      {
        label: t("지워진 원격 브랜치 정리 (prune)"),
        checked: prune,
        onSelect: () => {
          setPrune(!prune);
          writeJson(`ratatosk.prune:${repoKey}`, !prune);
        },
      },
    ]);

  // Auto fetch: every 5 minutes unless changed in the settings (0 turns it off).
  const [autoMin, setAutoMin] = useState(() => readJson<number>(AUTO_FETCH_KEY, AUTO_FETCH_DEFAULT));
  useEffect(() => {
    const on = () => setAutoMin(readJson<number>(AUTO_FETCH_KEY, AUTO_FETCH_DEFAULT));
    window.addEventListener("ratatosk-settings", on);
    return () => window.removeEventListener("ratatosk-settings", on);
  }, []);
  // When the last fetch (automatic or by hand) finished, and the last auto-fetch error shown,
  // so a failing remote is reported once instead of silently every interval.
  const lastFetchAt = useRef(0);
  const autoFetchErr = useRef<string | null>(null);
  const busyRef = useRef(false);
  busyRef.current = !!api.busy;
  // The automatic fetch isn't in `busy`: a slow one must not get a second one beside it.
  const autoFetching = useRef(false);
  const autoFetch = useRef<() => void>(() => {});
  autoFetch.current = () => {
    if (busyRef.current || autoFetching.current || Date.now() - lastFetchAt.current < 50_000) return;
    lastFetchAt.current = Date.now();
    if (ro) {
      void viewFetch(true);
      return;
    }
    autoFetching.current = true;
    void call(sessionId, { type: "fetch", remote: null, prune, background: true }, "done")
      .then(() => {
        autoFetchErr.current = null;
        // Like a fetch by hand: read the refs now instead of waiting for the server's watcher
        // (agentless mode polls, and a missed event would leave the new commits hidden).
        void api.refreshRefs().then(overlap.refreshSoon);
      })
      .catch((e: unknown) => {
        const msg = toRpcError(e).message;
        // It would have asked for a password, and nobody is there to answer: Fetch by hand asks.
        if (autoFetchErr.current === msg || needsPrompt(msg)) return;
        autoFetchErr.current = msg;
        api.toast({ kind: "error", text: t("자동 Fetch하지 못했습니다"), sub: msg.split("\n").find((l) => l.trim())?.trim().slice(0, 160) }, 8000);
      })
      .finally(() => (autoFetching.current = false));
  };
  useEffect(() => {
    if (!autoMin || offline || (!ro && !(refs?.remotes.length ?? 0))) return;
    const id = window.setInterval(() => autoFetch.current(), autoMin * 60_000);
    // Coming back to the window: fetch now if the last one is over a minute old.
    const onFocus = () => {
      if (document.visibilityState === "visible" && Date.now() - lastFetchAt.current > 60_000) autoFetch.current();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      clearInterval(id);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [autoMin, offline, ro, refs?.remotes.length]);

  // ───────────── command palette ─────────────

  const openPalette = () => {
    const blocked = ro ? t("읽기 전용 저장소에서는 터미널을 쓸 수 없습니다") : offline ? t("서버에 연결되어 있지 않습니다") : !target ? t("이 탭에서는 터미널을 쓸 수 없습니다") : undefined;
    open((c) => <CommandPalette actions={actions} shell={{ blocked, run: runInTerminal }} onClose={c} />);
  };

  const actions: Action[] = useMemo(() => {
    const all = buildActions();
    return ro ? all.filter((a) => isReadOnlyAction(a.id)) : all;
    function buildActions(): Action[] {
    const g = { repo: t("저장소"), branch: t("브랜치"), changes: t("변경"), view: t("보기"), app: "Ratatosk" };
    return [
      { id: "fetch", group: g.repo, label: t("Fetch"), disabled: offline, run: () => void fetchNow() },
      { id: "pull", group: g.repo, label: t("Pull ({mode})", { mode: PULL_LABEL()[pullMode] }), disabled: offline || !status?.upstream, run: () => void pullNow() },
      { id: "push", group: g.repo, label: t("Push"), disabled: offline || !headBranch, run: () => void pushNow() },
      { id: "vscode", group: g.repo, label: t("VS Code로 열기"), disabled: isExample, run: openVscode },
      { id: "ssh", group: g.repo, label: copyShellLabel, disabled: isExample, run: copyShell },
      { id: "picker", group: g.repo, label: t("다른 저장소 열기"), disabled: offline, run: onOpenPicker },
      { id: "remote", group: g.repo, label: t("원격 추가…"), disabled: offline, run: () => remoteForm("add") },
      { id: "reflog", group: g.repo, label: t("Reflog 보기 (잃어버린 커밋 찾기)"), disabled: offline, run: () => openReflog(null) },
      { id: "applyPatch", group: g.repo, label: t("패치 적용…"), disabled: applyPatchOff, run: () => openPatchDialog() },
      { id: "branch", group: g.branch, label: t("새 브랜치…"), disabled: offline, run: () => newBranch(null) },
      ...(refs?.local ?? []).filter((b) => !b.isHead).map((b) => ({ id: `co:${b.name}`, group: g.branch, label: t("{name:으로} 전환", { name: b.name }), disabled: bare || offline, run: () => askCheckout(b.name, false) })),
      { id: "tag", group: g.branch, label: t("HEAD에 태그 붙이기…"), disabled: offline || !api.info.headSha, run: () => api.info.headSha && newTag(api.info.headSha) },
      { id: "stash", group: g.changes, label: t("Stash…"), disabled: bare || offline || !hasWip, run: openStashDialog },
      { id: "pop", group: g.changes, label: t("Pop: 마지막 Stash 되살리기"), disabled: offline || !refs?.stashes.length, run: () => refs?.stashes[0] && void stashRun("pop", refs.stashes[0]) },
      { id: "undoCommit", group: g.changes, label: t("마지막 커밋 풀기 (Soft Reset)"), disabled: offline || !api.info.headSha, run: () => askReset("HEAD~1", "HEAD~1", "soft") },
      ...(status?.bisect
        ? [
            { id: "bisect:good", group: g.repo, label: t("Bisect: 좋음"), disabled: offline, run: () => bisectMark("good") },
            { id: "bisect:bad", group: g.repo, label: t("Bisect: 나쁨"), disabled: offline, run: () => bisectMark("bad") },
            { id: "bisect:skip", group: g.repo, label: t("Bisect: 건너뛰기"), disabled: offline, run: () => bisectMark("skip") },
            { id: "bisect:end", group: g.repo, label: t("Bisect: 끝내기"), disabled: offline, run: bisectEnd },
          ]
        : [{ id: "bisect:start", group: g.repo, label: t("Bisect 시작"), disabled: bare || offline || !!status?.operation || !api.info.headSha, run: () => bisectStart(api.info.headSha, []) }]),
      { id: "wip", group: g.view, label: t("작업 중인 변경 보기"), run: () => setSel({ kind: "wip" }) },
      { id: "search", group: g.view, label: t("커밋 검색"), kbd: "Ctrl K", run: () => searchRef.current?.focus() },
      { id: "codesearch", group: g.view, label: t("코드로 커밋 찾기"), disabled: offline, run: () => searchRef.current?.focus("code") },
      { id: "showall", group: g.view, label: t("숨긴 브랜치 모두 보이기"), disabled: !filter.hidden.length && !filter.solo.length, run: clearFilter },
      { id: "keys", group: g.view, label: t("단축키"), kbd: "Ctrl /", run: () => open((c) => <ShortcutsDialog onClose={c} />) },
      { id: "undo", group: g.repo, label: api.undo.undo ? undoLabel(api.undo.undo) : t("되돌릴 작업이 없습니다"), kbd: "Ctrl Z", disabled: offline || !api.undo.undo || !!api.undo.undo.blocked, run: () => void doUndo(false) },
      { id: "redo", group: g.repo, label: api.undo.redo ? redoLabel(api.undo.redo) : t("다시 실행할 작업이 없습니다"), kbd: "Ctrl Shift Z", disabled: offline || !api.undo.redo || !!api.undo.redo.blocked, run: () => void doUndo(true) },
      ...ZOOMS.map((z) => ({ id: `zoom:${z}`, group: g.view, label: t("화면 크기 {z}", { z: zoomLabel(z) }), kbd: z === 1 ? "Ctrl 0" : undefined, run: () => setZoom(z) })),
      { id: "gzoom:in", group: g.view, label: t("그래프 크게"), run: () => stepGraphZoom(1) },
      { id: "gzoom:out", group: g.view, label: t("그래프 작게"), run: () => stepGraphZoom(-1) },
      { id: "gzoom:reset", group: g.view, label: t("그래프 크기 100%"), run: () => stepGraphZoom(0) },
      ...GRAPH_THEMES.map((id) => ({ id: `gtheme:${id}`, group: g.view, label: t("그래프 테마: {name}", { name: graphThemeLabels()[id] }), run: () => setGraphTheme(id) })),
      { id: "settings", group: g.app, label: t("설정…"), kbd: "Ctrl ,", run: () => openSettings() },
      { id: "tour", group: g.app, label: t("화면 안내 다시 보기"), run: startTour },
      { id: "example", group: g.app, label: t("예제 저장소로 둘러보기"), run: openDemo },
      { id: "launchpad", group: g.app, label: t("Launchpad 열기"), run: openLaunchpad },
      { id: "workspaces", group: g.app, label: t("작업 공간"), run: openLaunchpad },
      { id: "overlap", group: g.repo, label: t("다른 브랜치와 겹치는 파일 확인"), disabled: offline || bare, run: () => void overlap.refresh() },
    ];
    }
  }, [ro, offline, pullMode, status?.upstream, headBranch, refs, hasWip, filter, api.info.headSha, target, info.root, prune, api.undo, isExample, status?.bisect, status?.operation]); // eslint-disable-line react-hooks/exhaustive-deps

  // Global keys while this tab is visible.
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      // App.tsx blocks browser chords (Ctrl+P print) with preventDefault, so only
      // Escape honours defaultPrevented (overlays stop their own Esc).
      if (e.isComposing) return;
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && e.key === "`") {
        e.preventDefault();
        if (!ro) toggleTerm();
        return;
      }
      // Keys typed into the terminal belong to the shell.
      if (e.target instanceof Element && e.target.closest(".term-panel")) return;
      if ((e.ctrlKey || e.metaKey) && (k === "k" || k === "f")) {
        e.preventDefault();
        searchRef.current?.focus();
      } else if ((e.ctrlKey || e.metaKey) && k === "p") {
        e.preventDefault();
        if (!document.querySelector(".scrim")) openPalette();
      } else if ((e.ctrlKey || e.metaKey) && !e.altKey && (k === "z" || k === "y") && !isEditable(e.target)) {
        if (document.querySelector(".scrim")) return;
        e.preventDefault();
        void doUndo(k === "y" || e.shiftKey);
      } else if ((e.ctrlKey || e.metaKey) && e.key === "/") {
        e.preventDefault();
        if (!document.querySelector(".scrim")) open((c) => <ShortcutsDialog onClose={c} />);
      } else if (e.key === "Escape" && !e.defaultPrevented && !isEditable(e.target) && !document.querySelector(".scrim, .ctx-menu") && !paneRef.current?.querySelector(".diff-pane, .sideview")) {
        // M6: overlays handle their own Esc first (and stop it). The diff pane closes on Esc first.
        if (!ro && sel.kind !== "wip") setSel({ kind: "wip" });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, ro, sel.kind, actions]);

  // Dev presets.
  useEffect(() => {
    if (!demo || demoDone.current || api.total === null || !refs || !status) return;
    demoDone.current = true;
    if (isDemo("commit")) {
      let pick = 3;
      for (let i = 1; i < 40; i++) if ((api.get(i)?.parents.length ?? 0) > 1) (pick = i), (i = 99);
      selectRow(pick, true);
    }
    if (isDemo("push-error")) void pushNow();
    if (isDemo("closed")) (window as unknown as { __ratatoskMock?: { drop: (s: string) => void } }).__ratatoskMock?.drop(sessionId);
    if (isDemo("loading")) setScrollTo({ index: 2400, nonce: 1 });
    if (isDemo("history")) setSide({ kind: "history", path: "src/graph/lanes.ts" });
    if (isDemo("blame")) setSide({ kind: "blame", path: "src/graph/lanes.ts", rev: null });
    if (isDemo("reflog")) openReflog(null);
    if (isDemo("compare")) {
      const a = api.get(3)?.sha;
      const b = api.get(9)?.sha;
      if (a && b) setSide({ kind: "compare", from: b, to: a, fromLabel: b.slice(0, 7), toLabel: a.slice(0, 7) });
    }
    if (isDemo("palette")) openPalette();
    if (isDemo("merge-options")) {
      const other = refs.local.find((b) => !b.isHead);
      if (other) askMerge(other.name);
    }
    if (isDemo("patch-apply"))
      openPatchDialog("From 3f2a1b9c8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3a Mon Sep 17 00:00:00 2001\nFrom: Dana Lee <dana@example.invalid>\nSubject: [PATCH] Clamp the lane count\n\n---\n src/graph/lanes.ts | 2 +-\n\ndiff --git a/src/graph/lanes.ts b/src/graph/lanes.ts\n--- a/src/graph/lanes.ts\n+++ b/src/graph/lanes.ts\n@@ -1 +1 @@\n-const MAX = 64;\n+const MAX = 128;\n");
    if (isDemo("rebase")) {
      const onto = api.get(3)?.sha;
      if (onto) openRebase(onto, onto.slice(0, 7));
    }
    if (isDemo("ctxmenu")) {
      selectRow(1, false);
      const box = paneRef.current?.getBoundingClientRect();
      if (box) rowMenu({ clientX: box.left + 420, clientY: box.top + 160 }, wipOff + 1);
    }
    if (isDemo("stashview") && refs.stashes[0]) setSel({ kind: "stash", stash: refs.stashes[0] });
    if (isDemo("terminal")) setTerm({ open: true, mounted: true, nonce: 1 });
    if (isDemo("mergeeditor") && firstTextConflict) setMergeReq({ path: firstTextConflict, nonce: 1 });
  }); // eslint-disable-line react-hooks/exhaustive-deps

  const busyOp = viewBusy ? "fetch" : api.busy ? (api.busy.label.toLowerCase() as "fetch" | "pull" | "push") : null;
  const askWeb = (url: string) =>
    open((c) => (
      <ConfirmDialog
        title={t("브라우저에서 열기")}
        message={t("기본 브라우저로 {url:을} 엽니다.", { url })}
        confirmLabel={t("열기")}
        onConfirm={() => void openExternal(url).catch(() => notify(t("브라우저를 열지 못했습니다"), "error"))}
        onClose={c}
      />
    ));
  const conn = tab.conn === "ready" ? "ok" : tab.conn === "connecting" || tab.conn === "uploading" ? "wait" : "off";

  const searchFn = useCallback(
    async (q: string) => {
      try {
        return (await call(sessionId, { type: "search", query: q, limit: 50 }, "searchHits")).rows;
      } catch (e) {
        api.readError(t("검색하지 못했습니다"), e);
        return [];
      }
    },
    [sessionId, api],
  );

  const codeSearch = useMemo<CodeSearchApi | undefined>(
    () =>
      // A read-only view holds no file contents: every commit searched would be downloaded.
      ro
        ? undefined
        : {
            search: (q, clientId) => call(sessionId, { type: "searchCode", ...q, limit: 100 }, "searchCodeHits", clientId),
            cancel: (clientId) => void bridge.cancel(sessionId, clientId),
            // A hit on a branch the graph hides has no row: its detail only, like a reflog entry.
            onJump: (sha) => {
              setSide(null);
              void showCommit(sha);
            },
          },
    [sessionId, ro, showCommit],
  );

  const wipLabel = status ? t("파일 {n}개 바뀜", { n: changeCount }) + (status.operation ? ` · ${t("{op} 중", { op: operationName(status.operation) })}` : "") : "";
  // M5: chips and fallbacks only from the row that really is the selected commit.
  const selRow = sel.kind === "row" ? api.get(sel.index) : undefined;
  const onHistory = useStable((path: string) => setSide({ kind: "history", path }));
  const onBlame = useStable((path: string, rev: string | null = null) => setSide({ kind: "blame", path, rev }));
  const closeSide = useCallback(() => setSide(null), []);
  // ───────────── reflog view ─────────────
  const openReflog = (reference: string | null) => setSide({ kind: "reflog", reference });
  const resetItems = (sha: string): MenuItem[] =>
    (["soft", "mixed", "hard"] as const).map((mode) => ({
      label: mode === "soft" ? "Soft" : mode === "mixed" ? "Mixed" : "Hard",
      icon: <RotateCcw size={13} />,
      danger: mode === "hard",
      hint: resetHint(mode),
      onSelect: () => askReset(sha, shortOf(sha), mode),
    }));
  const resetLabel = () => t("{branch:을} 여기로 Reset", { branch: headBranch ?? "HEAD" });
  const reflogResetOff = (sha: string) => bare || offline || sha === api.info.headSha;
  const reflogPickOff = (sha: string) => reflogResetOff(sha) || !headBranch;
  const reflogCherryPick = (sha: string) => void run({ type: "cherryPick", sha }, t("Cherry-pick하지 못했습니다"));
  const reflogActions: ReflogActions = {
    branch: ro || offline ? undefined : (sha) => newBranch(sha),
    reset: ro ? undefined : (el, sha) => rmenu.openAt(el, [{ kind: "header", label: resetLabel() }, ...resetItems(sha)]),
    cherryPick: ro ? undefined : reflogCherryPick,
    resetDisabled: reflogResetOff,
    cherryPickDisabled: reflogPickOff,
    copy: (sha) => copy(sha, "SHA"),
    menu: (ev, sha) => {
      ev.preventDefault?.();
      rmenu.open(ev, [
        { label: t("여기서 브랜치 만들기…"), icon: <GitBranchPlus size={13} />, disabled: offline, onSelect: () => newBranch(sha) },
        { kind: "sub", label: resetLabel(), icon: <RotateCcw size={13} />, disabled: reflogResetOff(sha), items: resetItems(sha) },
        { label: t("Cherry-pick"), icon: <GitMerge size={13} />, disabled: reflogPickOff(sha), onSelect: () => reflogCherryPick(sha) },
        { kind: "sep" },
        { label: t("SHA 복사"), icon: <Copy size={13} />, read: true, onSelect: () => copy(sha, "SHA") },
      ]);
    },
  };
  // ───────────── end reflog view ─────────────

  return (
    <div className="main" ref={mainRef} style={{ ["--side-w" as string]: `${sideNow}px`, ["--panel-w" as string]: `${panelNow}px` }}>
      <Sidebar
        refs={refs}
        hostLabel={isExample ? t("예제 저장소, 서버 없음") : view ? view.repo.fullName : (tab.hostLabel ?? tab.target ?? "")}
        conn={conn}
        stalled={stalled}
        latency={api.latency ?? tab.latencyMs ?? null}
        themePref={themePref}
        onTheme={onTheme}
        onUpdate={onUpdate}
        onSelectSha={jumpToSha}
        onCheckout={askCheckout}
        onStash={onStash}
        onNewBranch={newBranch}
        onSearch={useStable(() => searchRef.current?.focus())}
        onRepoMenu={repoMenu}
        onHeadMenu={headMenu}
        onBranchMenu={branchMenu}
        onTagMenu={tagMenu}
        onStashMenu={stashMenu}
        onRemoteMenu={remoteMenu}
        onAddRemote={addRemote}
        onClearStashes={clearStashes}
        hidden={filter.hidden}
        solo={filter.solo}
        onClearFilter={clearFilter}
        forgeSection={forgeUi.section}
        offline={offline}
        readOnly={ro}
        extraSections={ro ? undefined : extras.sections}
      />
      <Splitter
        className="side-split"
        value={sideNow}
        min={SIDE_MIN}
        max={sideMax}
        onChange={setSideW}
        onCommit={(v) => writeJson(SIDE_KEY, v)}
        onReset={() => {
          setSideW(null);
          writeJson(SIDE_KEY, null);
        }}
        label={t("사이드바 너비")}
        tip={t("끌어서 너비 조절")}
      />
      <div className="work">
        {titlebar}
        <div className="panes split">
          <div className="pane graph-pane" ref={paneRef} style={term.open ? { ["--term-h" as string]: `${termH}px` } : undefined}>
            <Toolbar
              refs={refs}
              headBranch={headBranch ?? null}
              headSha={api.info.headSha}
              ahead={status?.ahead ?? 0}
              behind={status?.behind ?? 0}
              busyOp={busyOp}
              offline={offline}
              canStash={hasWip && !bare}
              hasRemote={ro || (refs?.remotes.length ?? 0) > 0}
              readOnly={ro}
              hasUpstream={!!status?.upstream && !bare}
              onOp={op}
              onPullMenu={pullMenu}
              onPushMenu={pushMenu}
              onFetchMenu={fetchMenu}
              pullModeLabel={PULL_LABEL()[pullMode]}
              onCheckout={askCheckout}
              onNewBranch={() => newBranch(null)}
              prevBranch={lastBranch.current}
              bare={bare}
              onStash={openStashDialog}
              onPop={() => refs?.stashes[0] && void stashRun("pop", refs.stashes[0])}
              termOpen={term.open}
              onTerminal={toggleTerm}
              undo={undoBtn}
              redo={redoBtn}
              chip={<OverlapChip state={overlap.state} compact={paneW < 900} onRefresh={() => void overlap.refresh()} onPick={() => setSel({ kind: "wip" })} />}
              search={(size, onWide) => (
                <SearchBox
                  ref={searchRef}
                  iconOnly={size === "icon"}
                  // The overlap chip takes its room from the search box, not the branch picker.
                  compact={size !== "full" || paneW < 640 || (overlap.state.files.size > 0 && paneW < 900)}
                  onWide={onWide}
                  search={searchFn}
                  get={api.get}
                  ensure={api.ensure}
                  version={api.version}
                  gen={api.gen}
                  onJump={(row) => selectRow(row, true)}
                  initialQuery={isDemo("search", "codesearch") ? "lane" : undefined}
                  code={codeSearch}
                  initialScope={isDemo("codesearch") ? "code" : undefined}
                  repo={info.root}
                />
              )}
            />
            {view && <ViewBar view={view} onClone={() => onCloneView?.()} onWeb={askWeb} />}
            {offline && <OfflineBanner detail={tab.connDetail} reconnecting={tab.conn === "connecting" || tab.conn === "uploading"} onReconnect={onReconnect} />}
            {bisect && !ro && (
              <BisectBanner
                sessionId={sessionId}
                state={bisect}
                busy={offline || !!api.busy}
                onMark={(m) => bisectMark(m)}
                onShow={(sha) => void jumpToSha(sha)}
                onEnd={bisectEnd}
                blocked={bisectBlock}
                onRetry={() => bisectRun({ type: "bisectNext" }, t("Bisect 표시를 남기지 못했습니다"))}
                onStash={openStashDialog}
              />
            )}
            {((status?.operation && status.operation !== "bisect") || status?.squash) && !ro && (
              <OpBanner
                operation={status.operation ?? "squash"}
                stuck={status.operation === "am" && !conflicts && status.staged.length === 0}
                conflicts={conflicts}
                busy={offline || !!api.busy}
                onAction={opAction}
                onMergeEditor={firstTextConflict && !agentless && !bare ? () => { setSel({ kind: "wip" }); setMergeReq({ path: firstTextConflict, nonce: Date.now() }); } : undefined}
              />
            )}
            <Graph
              total={api.total ?? 0}
              hasWip={hasWip}
              wipLabel={wipLabel}
              get={api.get}
              ensure={api.ensure}
              version={api.version}
              gen={api.gen}
              findRow={api.findRow}
              selected={selectedDisplay}
              onSelect={onSelect}
              onRowMenu={rowMenu}
              order={orderSupported ? graphOrder : "topo"}
              onOrderMenu={orderMenu}
              dnd={ro ? undefined : graphDnd}
              scrollTo={scrollTo}
              marks={ro ? undefined : bisectMarks}
              candidates={ro ? undefined : bisectCandidates}
              headSha={api.info.headSha}
              headRow={api.headRow}
              theme={theme}
              loading={api.total === null}
              offline={offline}
              empty={
                <div className="empty-state">
                  <GitCommitHorizontal size={24} />
                  <b>{t("아직 커밋이 없습니다")}</b>
                  {!ro && <span className="dim">{t("파일을 스테이징하고 첫 커밋을 만드세요.")}</span>}
                </div>
              }
            />
            <Toasts toasts={api.toasts} busy={api.busy} onDismiss={api.dismissToast} onCancelBusy={api.cancelBusy} />
            {term.mounted && target && !ro && (
              <div className="term-dock" hidden={!term.open}>
                <Suspense fallback={null}>
                  <TerminalPanel
                    target={target}
                    cwd={info.root}
                    hostLabel={isExample ? t("예제") : (tab.hostLabel ?? target)}
                    theme={theme}
                    height={termH}
                    focusNonce={term.nonce}
                    run={termRun}
                    onRunTaken={() => setTermRun(null)}
                    onHeight={(h) => {
                      const max = Math.max(160, (paneRef.current?.clientHeight ?? 600) - 160);
                      const v = Math.round(Math.max(120, Math.min(max, h)));
                      setTermH(v);
                      writeJson("ratatosk.termH", v);
                    }}
                    onHide={() => setTerm((s) => ({ ...s, open: false }))}
                  />
                </Suspense>
              </div>
            )}
            <StatusBar
              version={tab.hello?.serverVersion ?? "?"}
              watchMode={api.watchMode}
              commits={api.total}
              latency={api.latency ?? tab.latencyMs ?? null}
              compact={paneW < 640}
              width={paneW}
              offline={offline}
              stalled={stalled}
              readOnly={ro}
            />
            <Suspense fallback={null}>
            {side?.kind === "history" && <HistoryView key={side.path} sessionId={sessionId} path={side.path} onClose={closeSide} onJump={jumpToSha} />}
            {side?.kind === "blame" && <BlameView key={`${side.rev ?? ""}:${side.path}`} sessionId={sessionId} path={side.path} rev={side.rev} onClose={closeSide} onJump={jumpToSha} />}
            {side?.kind === "reflog" && <ReflogView key={`reflog:${side.reference ?? ""}`} sessionId={sessionId} reference={side.reference} stamp={`${api.gen}:${api.info.headSha ?? ""}`} actions={reflogActions} onClose={closeSide} onShow={showCommit} onJump={jumpToSha} />}
            {side?.kind === "compare" && <CompareView key={`${side.from}..${side.to ?? ""}`} sessionId={sessionId} from={side.from} to={side.to} fromLabel={side.fromLabel} toLabel={side.toLabel} onClose={closeSide} />}
            {forgeUi.overlay}
            </Suspense>
          </div>
          <Splitter
            className="panel-split"
            value={panelNow}
            min={PANEL_MIN}
            max={panelMax}
            invert
            onChange={setPanelW}
            onCommit={(v) => writeJson(PANEL_KEY, v)}
            onReset={() => {
              setPanelW(null);
              writeJson(PANEL_KEY, null);
            }}
            label={t("오른쪽 칸 너비")}
            tip={t("끌어서 너비 조절")}
          />

          <div className="pane panel">
            <div className="ptabs" role="tablist">
              {!ro && (
                <button type="button" role="tab" aria-selected={sel.kind === "wip"} className={cx("ptab", sel.kind === "wip" && "on")} onClick={() => setSel({ kind: "wip" })}>
                  {hasWip && <span className={cx("live-dot", offline && "off")} />}
                  {bare ? t("작업 폴더 없음") : t("작업 중인 변경")}
                </button>
              )}
              <button
                type="button"
                role="tab"
                aria-selected={sel.kind !== "wip"}
                className={cx("ptab", sel.kind !== "wip" && "on")}
                disabled={!lastRow && sel.kind !== "stash" && sel.kind !== "commit"}
                data-tip={lastRow || sel.kind === "stash" ? undefined : t("그래프에서 커밋을 고르세요")}
                onClick={() => void (sel.kind === "commit" || openLastRow())}
              >
                {sel.kind === "stash" ? "Stash" : t("커밋 정보")}
              </button>
            </div>
            <DiffHost.Provider value={graphHost}>
              {sel.kind === "stash" ? (
                <CommitInfo key={sel.stash.sha} sessionId={sessionId} sha={sel.stash.sha} row={undefined} onJump={jumpToSha} onHistory={onHistory} stash={{ index: sel.stash.index, message: sel.stash.message }} stashActions={viewedStash && { offline, bare, run: (action) => onStash(action, viewedStash) }} />
              ) : sel.kind === "commit" ? (
                <CommitInfo key={sel.sha} sessionId={sessionId} sha={sel.sha} row={undefined} onJump={jumpToSha} onHistory={onHistory} onBlame={onBlame} />
              ) : sel.kind === "row" ? (
                selSha ? (
                  <CommitInfo key={selSha} sessionId={sessionId} sha={selSha} row={selRow?.sha === selSha ? selRow : undefined} onJump={jumpToSha} onHistory={onHistory} onBlame={onBlame} />
                ) : (
                  <div className="panel-body" />
                )
              ) : ro ? (
                <div className="panel-body">
                  <div className="empty-state tall">
                    <GitCommitHorizontal size={22} />
                    <b>{t("그래프에서 커밋을 고르세요")}</b>
                  </div>
                </div>
              ) : bare ? (
                <div className="panel-body">
                  <div className="empty-state tall">
                    <FolderGit2 size={22} />
                    <b>{t("작업 폴더가 없는 저장소입니다")}</b>
                    <span className="dim">{t("bare 저장소라 스테이징과 커밋은 할 수 없습니다. 기록 보기, 브랜치와 태그 관리는 됩니다.")}</span>
                  </div>
                </div>
              ) : null}
              {/* Stays mounted behind the other panels: the commit box, its options and a commit in progress live here. */}
              {!ro && !bare && (
                <ChangesPanel
                  api={api}
                  sessionId={sessionId}
                  offline={offline}
                  draftKey={repoKey}
                  onHistory={onHistory}
                  onBlame={onBlame}
                  restoreMessage={restoreMsg}
                  openMerge={mergeReq}
                  example={isExample}
                  overlaps={overlap.state.files}
                  hidden={sel.kind !== "wip"}
                />
              )}
            </DiffHost.Provider>
          </div>
        </div>
      </div>

      {/* M7: dialogs from a background tab wait until it's shown. */}
      {active && <Suspense fallback={null}>{dialog?.(close)}</Suspense>}
      {active && menu.node}
      {active && api.error && <ErrorDialog title={api.error.title} hint={api.error.hint} detail={api.error.detail} actions={api.error.actions} onClose={() => api.setError(null)} />}
    </div>
  );
}
