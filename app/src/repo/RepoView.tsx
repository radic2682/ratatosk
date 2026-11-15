import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { GitCommitHorizontal } from "lucide-react";
import { call, type UpdateInfo } from "../bridge";
import type { RepoInfo } from "../protocol";
import { changedCount } from "../core/changes";
import { demo, isDemo } from "../demo";
import { t } from "../i18n";
import type { Tab } from "../app/tabs";
import { readJson, writeJson } from "../core/storage";
import { ConfirmDialog, ErrorDialog } from "../ui/primitives";
import { Splitter } from "../ui/Splitter";
import type { ThemePref } from "../ui/theme";
import { cx, isEditable } from "../ui/util";
import { BranchDialog, OfflineBanner, StatusBar, Toasts } from "./bits";
import { ChangesPanel } from "./ChangesPanel";
import { CommitInfo } from "./CommitInfo";
import { DiffHost } from "./DiffView";
import { Graph } from "./Graph";
import { Sidebar } from "./Sidebar";
import { SearchBox, Toolbar, type SearchHandle } from "./Toolbar";
import { useRepo } from "./useRepo";

const SIDE_KEY = "strata.sideW";
const PANEL_KEY = "strata.panelW";
const SIDE_MIN = 200;
const SIDE_MAX = 420;
const SIDE_DEFAULT = 256;
const PANEL_MIN = 320;
const PANEL_DEFAULT = 400;

type Sel = { kind: "wip" } | { kind: "row"; index: number; sha: string | null };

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
}) {
  const sessionId = tab.sessionId!;
  const offline = tab.conn !== "ready";
  const api = useRepo(sessionId, info, !offline, onDisconnected);
  const { status, refs } = api;
  const [sel, setSel] = useState<Sel>({ kind: "wip" });
  const [lastRow, setLastRow] = useState<Sel | null>(null);
  const [scrollTo, setScrollTo] = useState<{ index: number; nonce: number } | null>(null);
  const [paneW, setPaneW] = useState(900);
  const [checkout, setCheckout] = useState<{ name: string; remote: boolean } | null>(null);
  const [dropStash, setDropStash] = useState<number | null>(null);
  const [branchDlg, setBranchDlg] = useState(isDemo("branch"));
  const paneRef = useRef<HTMLDivElement>(null);
  const mainRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<SearchHandle>(null);
  const demoDone = useRef(false);

  const changeCount = status ? changedCount(status.staged, status.unstaged) : 0;
  const hasWip = changeCount > 0;
  const wipOff = hasWip ? 1 : 0;
  const selectedDisplay = sel.kind === "wip" ? (hasWip ? 0 : null) : sel.index + wipOff;
  const selSha = sel.kind === "row" ? sel.sha ?? api.get(sel.index)?.sha ?? null : null;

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
  const sideMax = Math.min(SIDE_MAX, Math.round(mainW * 0.3));
  const sideAuto = mainW < 1280 ? 220 : SIDE_DEFAULT;
  const sideNow = Math.max(SIDE_MIN, Math.min(sideMax, sideW ?? sideAuto));
  const panesW = mainW - sideNow;
  const panelMax = Math.max(PANEL_MIN, Math.round(panesW * 0.5));
  const panelAuto = mainW < 1280 ? PANEL_MIN : PANEL_DEFAULT;
  const panelNow = Math.max(PANEL_MIN, Math.min(panelMax, panelW ?? panelAuto));

  const selectRow = useCallback((index: number, scroll: boolean) => {
    const s: Sel = { kind: "row", index, sha: null };
    setSel(s);
    setLastRow(s);
    if (scroll) setScrollTo({ index: index + wipOff, nonce: Date.now() });
  }, [wipOff]);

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
      if (sha) setSel({ ...sel, sha });
    }
  }, [api.version, sel]); // eslint-disable-line react-hooks/exhaustive-deps

  // After RefsChanged, find the selected commit again (new commits shift rows).
  useEffect(() => {
    if (api.gen === 0 || sel.kind !== "row" || !sel.sha) return;
    const sha = sel.sha;
    void api.findRow(sha).then((row) => {
      if (row === null) {
        setSel({ kind: "wip" });
        return;
      }
      if (row !== sel.index) {
        setSel({ kind: "row", index: row, sha });
        setScrollTo({ index: row + wipOff, nonce: Date.now() });
      }
    });
  }, [api.gen]); // eslint-disable-line react-hooks/exhaustive-deps

  const jumpToSha = useCallback(
    async (sha: string) => {
      const row = await api.findRow(sha);
      if (row === null) api.toast({ kind: "info", text: t("그래프에 없는 커밋입니다"), sub: sha.slice(0, 7) });
      else selectRow(row, true);
    },
    [api, selectRow],
  );

  // Global keys while this tab is visible.
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === "k" || e.key.toLowerCase() === "f")) {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.key === "Escape" && !isEditable(e.target) && sel.kind === "row" && !document.querySelector(".scrim")) {
        setSel({ kind: "wip" });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, sel.kind]);

  // Dev presets.
  useEffect(() => {
    if (!demo || demoDone.current || api.total === null || !refs || !status) return;
    demoDone.current = true;
    if (isDemo("commit")) {
      let pick = 3;
      for (let i = 1; i < 40; i++) if ((api.get(i)?.parents.length ?? 0) > 1) (pick = i), (i = 99);
      selectRow(pick, true);
    }
    if (isDemo("push-error")) void op("push");
    if (isDemo("closed")) (window as unknown as { __strataMock?: { drop: (s: string) => void } }).__strataMock?.drop(sessionId);
    if (isDemo("loading")) setScrollTo({ index: 2400, nonce: 1 });
  }); // eslint-disable-line react-hooks/exhaustive-deps

  const op = async (kind: "fetch" | "pull" | "push") => {
    if (kind === "fetch") await api.run({ type: "fetch", remote: null }, t("Fetch하지 못했습니다"), "Fetch");
    else if (kind === "pull") await api.run({ type: "pull" }, t("Pull하지 못했습니다"), "Pull");
    else await api.run({ type: "push", force: false, setUpstream: !status?.upstream }, t("Push하지 못했습니다"), "Push");
  };

  const busyOp = api.busy ? (api.busy.label.toLowerCase() as "fetch" | "pull" | "push") : null;
  const headBranch = status?.branch !== undefined ? status.branch : api.info.headBranch;
  const fromLabel = sel.kind === "row" && selSha ? t("커밋 {sha}", { sha: selSha.slice(0, 7) }) : headBranch ?? `HEAD ${api.info.headSha?.slice(0, 7) ?? ""}`;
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

  const wipLabel = status ? t("파일 {n}개 바뀜", { n: changeCount }) + (status.operation ? ` · ${status.operation === "merge" ? t("Merge 중") : status.operation}` : "") : "";

  return (
    <div className="main" ref={mainRef} style={{ ["--side-w" as string]: `${sideNow}px`, ["--panel-w" as string]: `${panelNow}px` }}>
      <Sidebar
        refs={refs}
        hostLabel={tab.hostLabel ?? tab.target ?? ""}
        conn={conn}
        latency={api.latency ?? tab.latencyMs ?? null}
        themePref={themePref}
        onTheme={onTheme}
        onUpdate={onUpdate}
        onSelectSha={jumpToSha}
        onCheckout={(name, remote) => setCheckout({ name, remote })}
        onStash={(action, index) => {
          if (action === "drop") setDropStash(index);
          else void api.run(action === "pop" ? { type: "stashPop", index } : { type: "stashApply", index }, t("Stash를 되살리지 못했습니다"));
        }}
        onNewBranch={() => setBranchDlg(true)}
        onSearch={() => searchRef.current?.focus()}
        onOpenPicker={onOpenPicker}
        offline={offline}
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
          <div className="pane graph-pane" ref={paneRef}>
            <Toolbar
              width={paneW}
              refs={refs}
              headBranch={headBranch ?? null}
              headSha={api.info.headSha}
              ahead={status?.ahead ?? 0}
              behind={status?.behind ?? 0}
              busyOp={busyOp}
              offline={offline}
              canStash={hasWip}
              hasRemote={(refs?.remotes.length ?? 0) > 0}
              hasUpstream={!!status?.upstream}
              onOp={op}
              onCheckout={(name, remote) => setCheckout({ name, remote })}
              onNewBranch={() => setBranchDlg(true)}
              onStash={() => api.run({ type: "stashSave", message: null, includeUntracked: true }, t("Stash하지 못했습니다"))}
              onPop={() => api.run({ type: "stashPop", index: 0 }, t("Pop하지 못했습니다"))}
              search={
                <SearchBox
                  ref={searchRef}
                  compact={paneW < 640}
                  search={searchFn}
                  get={api.get}
                  ensure={api.ensure}
                  version={api.version}
                  onJump={(row) => selectRow(row, true)}
                  initialQuery={isDemo("search") ? "lane" : undefined}
                />
              }
            />
            {offline && <OfflineBanner detail={tab.connDetail} reconnecting={tab.conn === "connecting" || tab.conn === "uploading"} onReconnect={onReconnect} />}
            <Graph
              total={api.total ?? 0}
              hasWip={hasWip}
              wipLabel={wipLabel}
              get={api.get}
              ensure={api.ensure}
              version={api.version}
              gen={api.gen}
              selected={selectedDisplay}
              onSelect={onSelect}
              scrollTo={scrollTo}
              headSha={api.info.headSha}
              headRow={api.headRow}
              theme={theme}
              loading={api.total === null}
              empty={
                <div className="empty-state">
                  <GitCommitHorizontal size={24} />
                  <b>{t("아직 커밋이 없습니다")}</b>
                  <span className="dim">{t("파일을 스테이징하고 첫 커밋을 만드세요.")}</span>
                </div>
              }
            />
            <Toasts toasts={api.toasts} busy={api.busy} onDismiss={api.dismissToast} onCancelBusy={api.cancelBusy} />
            <StatusBar
              version={tab.hello?.serverVersion ?? "?"}
              watchMode={api.watchMode}
              commits={api.total}
              latency={api.latency ?? tab.latencyMs ?? null}
              compact={paneW < 640}
              offline={offline}
            />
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
              <button type="button" role="tab" aria-selected={sel.kind === "wip"} className={cx("ptab", sel.kind === "wip" && "on")} onClick={() => setSel({ kind: "wip" })}>
                {hasWip && <span className="live-dot" />}
                {t("작업 중인 변경")}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={sel.kind === "row"}
                className={cx("ptab", sel.kind === "row" && "on")}
                disabled={!lastRow}
                data-tip={lastRow ? undefined : t("그래프에서 커밋을 고르세요")}
                onClick={() => lastRow && setSel(lastRow)}
              >
                {t("커밋 정보")}
              </button>
            </div>
            <DiffHost.Provider value={graphHost}>
            {sel.kind === "row" ? (
              selSha ? (
                <CommitInfo key={selSha} sessionId={sessionId} sha={selSha} row={api.get(sel.index)} onJump={jumpToSha} />
              ) : (
                <div className="panel-body" />
              )
            ) : (
              <ChangesPanel api={api} sessionId={sessionId} offline={offline} />
            )}
            </DiffHost.Provider>
          </div>
        </div>
      </div>

      {checkout && (
        <ConfirmDialog
          title={t("브랜치 전환")}
          confirmLabel={t("전환")}
          message={
            <>
              {checkout.remote
                ? t("{remote:을} 받아 {local} 브랜치로 전환합니다.", { remote: checkout.name, local: checkout.name.replace(/^[^/]+\//, "") })
                : t("{name:으로} 전환합니다.", { name: checkout.name })}
              {hasWip && <span className="dialog-note">{t("바뀐 파일 {n}개는 그대로 따라갑니다.", { n: changeCount })}</span>}
            </>
          }
          onConfirm={() => api.run({ type: "checkout", branch: checkout.name }, t("전환하지 못했습니다"))}
          onClose={() => setCheckout(null)}
        />
      )}
      {dropStash !== null && (
        <ConfirmDialog
          title={t("Stash 지우기")}
          danger
          confirmLabel={t("지우기")}
          message={
            <>
              {t("{name:을} 지웁니다. 되돌릴 수 없습니다.", { name: refs?.stashes[dropStash]?.message ?? `stash@{${dropStash}}` })}
            </>
          }
          onConfirm={() => api.run({ type: "stashDrop", index: dropStash }, t("Stash를 지우지 못했습니다"))}
          onClose={() => setDropStash(null)}
        />
      )}
      {branchDlg && (
        <BranchDialog
          from={fromLabel}
          onCreate={(name, co) => api.run({ type: "createBranch", name, start: sel.kind === "row" ? selSha : null, checkout: co }, t("브랜치를 만들지 못했습니다"))}
          onClose={() => setBranchDlg(false)}
        />
      )}
      {api.error && <ErrorDialog title={api.error.title} hint={api.error.hint} detail={api.error.detail} onClose={() => api.setError(null)} />}
    </div>
  );
}
