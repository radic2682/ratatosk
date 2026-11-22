import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { stepZoom } from "./ui/zoom";
import { bridge, call, DEMO_REPO, DEMO_TARGET, isDemoTarget, newSessionId, LOCAL_TARGET, toRpcError, type HostEntry, type PromptPayload, type UpdateInfo } from "./bridge";
import { onAppRequest, type SettingsSection } from "./app/appEvents";
import { RestoreScreen } from "./app/RestoreScreen";
import { TourHost } from "./app/Tour";
import { modeFor, usePrefs } from "./core/prefs";
import { loadSession, saveSession, sessionOf, type SavedSession } from "./core/session";
import { GlobalNotices, UpdateNotice } from "./app/Notices";
import { forge, toForgeError, type ForgeRepo } from "./forge/api";
import { errorLine } from "./forge/util";
import { sameView, type TabView } from "./core/viewMode";
import { ConnectScreen } from "./app/ConnectScreen";
import { PromptDialog } from "./app/PromptDialog";
import { RepoOpening } from "./app/RepoOpening";
import { RepoPicker } from "./app/RepoPicker";
import { hostLabel, newTab, patchTabs, type Tab } from "./app/tabs";
import { TitleBar } from "./app/TitleBar";
import { demo, isDemo } from "./demo";
import type { RepoInfo } from "./protocol";
import { RepoView } from "./repo/RepoView";
import { rememberRepo } from "./core/storage";
import { parentDir } from "./core/text";
import { getLang, getLangPref, onLangChange } from "./i18n";
import { useTheme } from "./ui/theme";
import { TooltipLayer } from "./ui/Tooltip";

let demoStarted = false;

const SettingsDialog = lazy(() => import("./app/Settings").then((m) => ({ default: m.SettingsDialog })));
const LaunchpadView = lazy(() => import("./launchpad/Launchpad").then((m) => ({ default: m.Launchpad })));

/** A wrong answer makes ssh ask the same question again; the dialog says so. */
const RETRY_WINDOW_MS = 90_000;

/** Dev preset (#demo=restore): a saved session to offer. */
const SAMPLE_SESSION: SavedSession = {
  tabs: [{ target: "dev-server", path: "~/projects/ratatosk" }, { target: "build-01", path: "~/projects/ml-pipeline" }, { target: "gpu-box" }],
  active: 0,
};

export default function App() {
  const theme = useTheme();
  const [lang, setLangState] = useState(getLang);
  useEffect(() => {
    const off = onLangChange(() => setLangState(getLang()));
    return () => void off();
  }, []);
  const [tabs, setTabs] = useState<Tab[]>(() => [newTab()]);
  const [active, setActive] = useState(() => tabs[0].id);
  const [hosts, setHosts] = useState<HostEntry[] | null>(null);
  const [hostsError, setHostsError] = useState<string | null>(null);
  const [prompts, setPrompts] = useState<PromptPayload[]>([]);
  const [update, setUpdate] = useState<UpdateInfo | null>(null);
  const [settings, setSettings] = useState<SettingsSection | null>(() => (isDemo("about") ? "about" : isDemo("settings") ? "general" : null));
  const prefs = usePrefs();
  const [launchpad, setLaunchpad] = useState(() => isDemo("launchpad", "workspaces"));
  // Session restore: offered on the connect screen until taken, dismissed, or replaced by new work.
  const [offer, setOffer] = useState<SavedSession | null>(() => (demo ? (isDemo("restore") ? SAMPLE_SESSION : null) : prefs.restoreSession ? loadSession() : null));
  /** Last answered prompt per target and kind, to tell a re-ask (wrong password) from a first ask. */
  const answered = useRef(new Map<string, number>());
  const [retryPrompts, setRetryPrompts] = useState<Set<string>>(new Set());
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const hostsRef = useRef<HostEntry[]>([]);
  /** Session id of each tab's connect attempt in progress (made here, so cancel can stop ssh and events can be routed). */
  const connectIds = useRef(new Map<string, string>());
  /** Bumped per connect attempt so a cancelled attempt's late result is dropped. */
  const attempt = useRef(new Map<string, number>());

  const patch = useCallback((id: string, p: Partial<Tab> | ((t: Tab) => Partial<Tab>)) => {
    // Same state when nothing changed (a periodic latency event), so no tab re-renders.
    setTabs((ts) => patchTabs(ts, id, p));
  }, []);

  /** `quiet`: refresh in place (new tab) without the loading state. */
  const loadHosts = useCallback((quiet = false) => {
    if (!quiet) setHosts(null);
    setHostsError(null);
    bridge
      .listHosts()
      .then((h) => {
        hostsRef.current = h;
        setHosts(h);
      })
      .catch((e) => setHostsError(toRpcError(e).message));
  }, []);
  useEffect(() => loadHosts(), [loadHosts]);

  // Backend messages follow the same language; check for updates once on start.
  useEffect(() => {
    const p = getLangPref();
    void bridge.setLanguage(p === "system" ? null : p).catch(() => {});
    const id = window.setTimeout(() => {
      bridge
        .checkUpdate()
        .then((u) => u.available && setUpdate(u))
        .catch(() => {});
    }, 1500);
    return () => clearTimeout(id);
  }, []);

  useEffect(() => {
    const offPrompt = bridge.onPrompt((p) => {
      const at = answered.current.get(`${p.sessionTarget}\n${p.kind}`);
      if (at && Date.now() - at < RETRY_WINDOW_MS && p.kind !== "hostKey") setRetryPrompts((s) => new Set(s).add(p.promptId));
      setPrompts((q) => [...q, p]);
    });
    const offPromptClosed = bridge.onPromptClosed(({ promptId }) => setPrompts((q) => q.filter((x) => x.promptId !== promptId)));
    const offConn = bridge.onConnection((c) => {
      const owner = tabsRef.current.find((t) => t.sessionId === c.sessionId);
      const attemptTab = [...connectIds.current].find(([, sid]) => sid === c.sessionId)?.[0];
      const id = owner?.id ?? attemptTab;
      if (!id) return;
      // While a connect is pending, "ready" waits for connect() itself (and openRepo on
      // reconnect), so the tab never shows "connected" against a session it doesn't own yet.
      const pending = connectIds.current.get(id) === c.sessionId && c.sessionId !== owner?.sessionId;
      patch(id, (t) => ({
        conn: c.state === "ready" && pending ? t.conn : c.state,
        connDetail: c.detail ?? (c.state === "closed" ? t.connDetail : null),
        // The repo view measures its own round trip; this is only the first value.
        latencyMs: t.latencyMs != null ? t.latencyMs : (c.latencyMs ?? t.latencyMs),
      }));
    });
    return () => {
      offPrompt();
      offPromptClosed();
      offConn();
    };
  }, [patch]);

  const connect = useCallback(
    async (tabId: string, target: string, repoPath?: string, cloneRepo?: ForgeRepo, view?: TabView) => {
      const n = (attempt.current.get(tabId) ?? 0) + 1;
      attempt.current.set(tabId, n);
      const live = () => attempt.current.get(tabId) === n && tabsRef.current.some((t) => t.id === tabId);
      // A newer attempt replaces the older one: stop the old ssh.
      const older = connectIds.current.get(tabId);
      if (older) void bridge.disconnect(older).catch(() => {});
      const sid = newSessionId(target);
      connectIds.current.set(tabId, sid);
      patch(tabId, { target, hostLabel: view ? view.repo.fullName : hostLabel(target, hostsRef.current), demo: isDemoTarget(target), restore: false, conn: "connecting", connDetail: null, error: undefined, pendingRepo: repoPath, pendingClone: cloneRepo, view, viewSync: !!view });
      let syncing = !!view;
      try {
        if (view) {
          // A read-only view: the app's bare copy of the repository first (clone, or fetch), then the
          // local server opens that folder.
          const synced = await forge.openView(view.accountId, view.repo.fullName);
          if (!live()) return;
          repoPath = synced.path;
          syncing = false;
          patch(tabId, { viewSync: false, pendingRepo: repoPath });
        }
        const res = await bridge.connect(target, isDemoTarget(target) ? undefined : modeFor(target), view?.accountId, sid);
        if (!live()) {
          void bridge.disconnect(res.sessionId).catch(() => {});
          return;
        }
        if (!repoPath) {
          patch(tabId, { sessionId: res.sessionId, hello: res.hello, conn: "ready", phase: "picker" });
          return;
        }
        // Reopen first; the repo view only gets the new session once the server has the repo
        // open, otherwise its first reads race openRepo and fail with noRepo.
        try {
          const opened = await call(res.sessionId, { type: "openRepo", path: repoPath }, "repo");
          if (!live()) {
            void bridge.disconnect(res.sessionId).catch(() => {});
            return;
          }
          if (!isDemoTarget(target) && !view) rememberRepo(target, repoPath, opened.info.name, opened.info.headBranch);
          patch(tabId, { sessionId: res.sessionId, hello: res.hello, conn: "ready", phase: "repo", info: opened.info, pendingRepo: undefined });
        } catch (e) {
          if (!live()) {
            void bridge.disconnect(res.sessionId).catch(() => {});
            return;
          }
          if (view) {
            // No folder picker for a view: back to the connect screen, with a way to try again.
            void bridge.disconnect(res.sessionId).catch(() => {});
            patch(tabId, { conn: "idle", pendingRepo: undefined, viewSync: false, error: toRpcError(e).message });
            return;
          }
          patch(tabId, { sessionId: res.sessionId, hello: res.hello, conn: "ready", phase: "picker", pendingRepo: undefined, pickerPath: parentDir(repoPath), error: toRpcError(e).message });
        }
      } catch (e) {
        if (attempt.current.get(tabId) !== n) return;
        if (view && syncing) {
          // The copy could not be made: say why on the connect screen (git's own words under 자세히).
          const fe = toForgeError(e);
          if (fe.code !== "cancelled") patch(tabId, { conn: "idle", viewSync: false, pendingRepo: undefined, error: errorLine(fe) + (fe.detail ? "\n\n" + fe.detail : "") });
          else patch(tabId, { conn: "idle", viewSync: false, pendingRepo: undefined, view: undefined });
          return;
        }
        const err = toRpcError(e);
        // Cancelling an ssh prompt cancels the connect: no error to show (the backend says so in words).
        const cancelled = err.code === "cancelled" || /^(연결을 취소했습니다|Connection cancelled)\.?$/.test(err.message.trim()); // i18n-ignore
        patch(tabId, (t) => ({ conn: t.phase === "repo" ? "closed" : "idle", error: cancelled ? undefined : err.message, connDetail: t.phase === "repo" ? err.message : null }));
      } finally {
        if (connectIds.current.get(tabId) === sid) connectIds.current.delete(tabId);
      }
    },
    [patch],
  );


  /** Stops the backend's clone or fetch of a read-only tab that is still making its copy. */
  const stopViewSync = (t: Tab | undefined) => {
    if (t?.view && t.viewSync) void forge.cancelView(t.view.accountId, t.view.repo.fullName).catch(() => {});
  };

  const cancelConnect = (tabId: string) => {
    attempt.current.set(tabId, (attempt.current.get(tabId) ?? 0) + 1);
    // Stops ssh (or the repo open that follows it) for this attempt.
    const sid = connectIds.current.get(tabId);
    if (sid) {
      connectIds.current.delete(tabId);
      void bridge.disconnect(sid).catch(() => {});
    }
    stopViewSync(tabsRef.current.find((x) => x.id === tabId));
    patch(tabId, (t) => (t.phase === "repo" ? { conn: "closed", pendingRepo: undefined } : { conn: "idle", connDetail: null, pendingRepo: undefined, pendingClone: undefined, view: undefined, viewSync: false }));
  };

  const addTab = useCallback((from?: string) => {
    // ~/.ssh/config may have changed since the app started.
    loadHosts(true);
    const t: Tab = { ...newTab(), born: Date.now(), openedFrom: from };
    setTabs((ts) => [...ts, t]);
    setActive(t.id);
    return t.id;
  }, [loadHosts]);

  const closeTab = useCallback(
    (id: string) => {
      const t = tabsRef.current.find((x) => x.id === id);
      if (t?.sessionId) void bridge.disconnect(t.sessionId);
      const pendingSid = connectIds.current.get(id);
      if (pendingSid) {
        connectIds.current.delete(id);
        void bridge.disconnect(pendingSid).catch(() => {});
      }
      stopViewSync(t);
      attempt.current.set(id, (attempt.current.get(id) ?? 0) + 1);
      const rest = tabsRef.current.filter((x) => x.id !== id);
      if (rest.length === 0) {
        const fresh = newTab();
        setTabs([fresh]);
        setActive(fresh.id);
        return;
      }
      setTabs(rest);
      if (id === active) {
        // A tab opened from another repo goes back there, like a browser tab.
        const opener = t?.openedFrom ? rest.find((x) => x.id === t.openedFrom) : undefined;
        const i = tabsRef.current.findIndex((x) => x.id === id);
        setActive((opener ?? rest[Math.min(i, rest.length - 1)]).id);
      }
    },
    [active],
  );

  const leaveToConnect = (t: Tab) => {
    if (t.sessionId) void bridge.disconnect(t.sessionId);
    patch(t.id, { phase: "connect", sessionId: undefined, conn: "idle", info: undefined, error: undefined, view: undefined, viewSync: false, ...(t.demo || t.view ? { demo: false, target: undefined, hostLabel: undefined } : {}) });
  };

  /** Opens a forge repository read-only in this tab (or goes to the tab that already shows it). */
  const openView = (tabId: string, repo: ForgeRepo, accountId: string) => {
    const view: TabView = { accountId, repo };
    const open = tabsRef.current.find((x) => x.id !== tabId && x.view && sameView(x.view, view));
    if (open) return setActive(open.id);
    void connect(tabId, LOCAL_TARGET, undefined, undefined, view);
  };

  /** The Clone button of a read-only tab: the place chooser, on a new tab so the view stays open. */
  const cloneFromView = (t: Tab) => {
    if (!t.view) return;
    const id = addTab(t.id);
    patch(id, { choosePlace: t.view.repo });
  };

  /** Opens the example repo: its existing tab, else this blank tab, else a new one. */
  const openDemoTab = useCallback(() => {
    const ts = tabsRef.current;
    const existing = ts.find((x) => x.demo);
    if (existing) {
      setActive(existing.id);
      return;
    }
    const cur = ts.find((x) => x.id === active);
    const blank = cur && !cur.target && cur.phase === "connect" && cur.conn === "idle" ? cur.id : null;
    const id = blank ?? addTab();
    void connect(id, DEMO_TARGET, DEMO_REPO);
  }, [active, addTab, connect]);

  /** Reopens last session's tabs; the selected one connects now, the rest when clicked. */
  const restoreSession = useCallback(
    (s: SavedSession) => {
      setOffer(null);
      const fresh: Tab[] = s.tabs.map((x) => ({ ...newTab(), target: x.target, hostLabel: hostLabel(x.target, hostsRef.current), restore: true, restorePath: x.path }));
      const keep = tabsRef.current.filter((x) => x.target || x.phase !== "connect");
      setTabs([...keep, ...fresh]);
      const pick = fresh[s.active] ?? fresh[0];
      setActive(pick.id);
      // Reconnecting every host at once could stack several password or OTP prompts the user
      // didn't ask for; only the selected tab connects, the others wait for a click.
      void connect(pick.id, pick.target!, pick.restorePath);
    },
    [connect],
  );

  /** Opens a workspace: repos already open are kept, the rest become tabs that reconnect when clicked (the first one now). */
  const openWorkspace = useCallback(
    (repos: { target: string; path: string }[]) => {
      const ts = tabsRef.current;
      const isOpen = (r: { target: string; path: string }) => ts.find((x) => x.target === r.target && (x.info?.root ?? x.restorePath ?? x.pendingRepo) === r.path);
      const fresh: Tab[] = repos.filter((r) => !isOpen(r)).map((r) => ({ ...newTab(), target: r.target, hostLabel: hostLabel(r.target, hostsRef.current), restore: true, restorePath: r.path }));
      if (!fresh.length) {
        const first = repos.map(isOpen).find(Boolean);
        if (first) setActive(first.id);
        return;
      }
      const keep = ts.filter((x) => x.target || x.phase !== "connect");
      setTabs([...keep, ...fresh]);
      setActive(fresh[0].id);
      // Like session restore: one connect now, the others on click, so no stack of prompts.
      void connect(fresh[0].id, fresh[0].target!, fresh[0].restorePath);
    },
    [connect],
  );

  // Remember open tabs (target + repo path only) while the setting is on.
  useEffect(() => {
    if (demo) return;
    if (!prefs.restoreSession) {
      saveSession(null);
      return;
    }
    const s = sessionOf(
      // A read-only view's folder is the app's own cache: such tabs are left out, like the example.
      tabs.map((x) => ({ id: x.id, target: x.target, path: x.restore ? x.restorePath : (x.info?.root ?? x.pendingRepo), demo: x.demo || !!x.view })),
      active,
    );
    // Keep the last session until it is taken or something new replaces it.
    if (offer && !s) return;
    if (offer) setOffer(null);
    saveSession(s);
  }, [tabs, active, prefs.restoreSession, offer]);

  useEffect(
    () =>
      onAppRequest((r) => {
        if (r.kind === "settings") setSettings(r.section ?? "general");
        else if (r.kind === "demo") openDemoTab();
        else if (r.kind === "launchpad") setLaunchpad(true);
      }),
    [openDemoTab],
  );

  // Tab shortcuts; block browser chords that would break the app (reload, print, find).
  // Ctrl+P is blocked here (print) and opens the command palette in RepoView.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === "F5" || e.key === "F3" || e.key === "F7") {
        e.preventDefault();
        return;
      }
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      // Ctrl+W, Ctrl+T … typed into the built-in terminal belong to the shell.
      if (e.target instanceof Element && e.target.closest(".term-panel") && e.key !== "Tab") return;
      const k = e.key.toLowerCase();
      // 화면 크기: Ctrl + = / - / 0 (also the numpad keys).
      if (k === "=" || k === "+" || k === "-" || k === "_" || k === "0") {
        e.preventDefault();
        stepZoom(k === "0" ? 0 : k === "-" || k === "_" ? -1 : 1);
        return;
      }
      if (k === "," && !document.querySelector(".scrim, .tour-layer")) {
        e.preventDefault();
        setSettings("general");
        return;
      }
      if (["p", "r", "s", "u", "g", "j", "h", "o", "n"].includes(k) || (e.shiftKey && k === "i" && import.meta.env.PROD)) {
        e.preventDefault();
        return;
      }
      // A dialog (or the tour) owns the keyboard: tab chords would leave it over another tab.
      if ((k === "t" || k === "w" || e.key === "Tab") && document.querySelector(".scrim, .tour-layer")) return;
      if (k === "t") {
        e.preventDefault();
        addTab();
      } else if (k === "w") {
        e.preventDefault();
        closeTab(active);
      } else if (e.key === "Tab") {
        e.preventDefault();
        const ts = tabsRef.current;
        const i = ts.findIndex((t) => t.id === active);
        setActive(ts[(i + (e.shiftKey ? ts.length - 1 : 1)) % ts.length].id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, addTab, closeTab]);

  // Dev presets (mock only).
  useEffect(() => {
    if (!demo || demoStarted) return;
    demoStarted = true;
    const first = tabsRef.current[0].id;
    const repoDemos: Record<string, string> = {
      merge: "~/projects/firmware",
      mergeeditor: "~/projects/firmware",
      detached: "/srv/git/infra",
      empty: "~/projects/empty-repo",
      wide: "~/projects/octopus",
    };
    const name = demo.name;
    if (name === "example" || name === "tour") void connect(first, DEMO_TARGET, DEMO_REPO);
    else if (name === "prompt") void connect(first, "gpu-box");
    else if (name === "password") void connect(first, "legacy-nas");
    else if (name === "hostkey") void connect(first, "dev@new-host.example.com");
    else if (name === "upload" || name === "connecting") void connect(first, "build-01");
    else if (name === "error-connect") void connect(first, "offline-box");
    else if (name === "picker") {
      patch(first, { pickerPath: "/home/dev/projects" });
      void connect(first, "dev-server");
    } else if (repoDemos[name]) void connect(first, "dev-server", repoDemos[name]);
    else if (!["nohosts", "connect", "restore", "about", "settings", "tour-connect"].includes(name)) {
      void connect(first, "dev-server", "~/projects/ratatosk");
      if (name === "main") {
        const t2 = newTab();
        const t3 = newTab();
        setTabs((ts) => [...ts, t2, t3]);
        void connect(t2.id, "build-01", "~/projects/ml-pipeline");
        void connect(t3.id, "dev-server", "~/projects/firmware");
      }
    }
  }, [connect, patch]);

  const activeTab = tabs.find((t) => t.id === active) ?? tabs[0];
  const titlebar = (brand: boolean) => (
    <TitleBar
      tabs={tabs}
      active={activeTab.id}
      brand={brand}
      themePref={theme.pref}
      onTheme={theme.set}
      onUpdate={setUpdate}
      onSelect={setActive}
      onClose={closeTab}
      onAdd={() => addTab()}
    />
  );

  return (
    <div className="app" lang={lang}>
      {tabs.map((t) => {
        const isActive = t.id === activeTab.id;
        let body: React.ReactNode;
        if (t.phase === "repo" && t.info && t.sessionId) {
          body = (
            <RepoView
              key={t.sessionId}
              tab={t}
              info={t.info}
              active={isActive}
              titlebar={titlebar(false)}
              themePref={theme.pref}
              theme={theme.effective}
              onTheme={theme.set}
              onUpdate={setUpdate}
              onReconnect={() => t.target && (t.view ? connect(t.id, t.target, undefined, undefined, t.view) : connect(t.id, t.target, t.info?.root))}
              onOpenPicker={() => (t.view ? leaveToConnect(t) : patch(t.id, { phase: "picker", pickerPath: t.info ? parentDir(t.info.root) : undefined }))}
              onCloneView={() => cloneFromView(t)}
              onDisconnected={(detail) => patch(t.id, (x) => (x.conn === "closed" ? {} : { conn: "closed", connDetail: detail }))}
              onStalled={(stalled) => patch(t.id, (x) => ((x.stalled ?? false) === stalled ? {} : { stalled }))}
              onOpenRepoTab={(path) => {
                if (!t.target) return;
                // Already open (or opening) in a tab: go there instead of opening it twice.
                const open = tabsRef.current.find((x) => x.target === t.target && (x.info?.root ?? x.pendingRepo ?? x.restorePath) === path);
                if (open) return setActive(open.id);
                const id = addTab(t.id);
                void connect(id, t.target, path);
              }}
            />
          );
        } else if (t.openedFrom && t.phase === "connect" && t.pendingRepo && (t.conn === "connecting" || t.conn === "uploading" || t.conn === "ready")) {
          body = <RepoOpening tab={t} titlebar={titlebar(false)} onCancel={() => closeTab(t.id)} />;
        } else {
          body = (
            <div className="shell">
              {titlebar(true)}
              <div className="panes">
                {t.phase === "picker" && t.sessionId ? (
                  <RepoPicker
                    key={t.sessionId}
                    tab={t}
                    initialPath={t.pickerPath}
                    initialClone={t.pendingClone}
                    onCloneShown={() => patch(t.id, { pendingClone: undefined })}
                    onOpened={(info: RepoInfo, path: string) => {
                      rememberRepo(t.target!, path, info.name, info.headBranch ?? null);
                      patch(t.id, { phase: "repo", info, error: undefined });
                    }}
                    onLeave={() => leaveToConnect(t)}
                    onReconnect={() => t.target && connect(t.id, t.target)}
                  />
                ) : t.restore && t.target ? (
                  <RestoreScreen tab={t} onConnect={() => void connect(t.id, t.target!, t.restorePath)} onForget={() => patch(t.id, { restore: false, target: undefined, hostLabel: undefined, restorePath: undefined })} />
                ) : (
                  <ConnectScreen
                    tab={t}
                    hosts={hosts}
                    hostsError={hostsError}
                    onConnect={(target, repo, clone) => connect(t.id, target, repo, clone)}
                    onOpenView={(repo, accountId) => openView(t.id, repo, accountId)}
                    onPlaceShown={() => patch(t.id, { choosePlace: undefined })}
                    onCancel={() => cancelConnect(t.id)}
                    onRetryHosts={() => loadHosts()}
                    onDemo={openDemoTab}
                    offer={offer}
                    onRestore={restoreSession}
                    onDismissOffer={() => {
                      setOffer(null);
                      saveSession(null);
                    }}
                  />
                )}
              </div>
            </div>
          );
        }
        return (
          <div key={t.id} className="tabview" hidden={!isActive} inert={!isActive}>
            {body}
          </div>
        );
      })}
      {prompts[0] && (
        <PromptDialog
          key={prompts[0].promptId}
          prompt={prompts[0]}
          retry={retryPrompts.has(prompts[0].promptId)}
          onAnswer={(a) => {
            const id = prompts[0].promptId;
            const key = `${prompts[0].sessionTarget}\n${prompts[0].kind}`;
            if (a === null) answered.current.delete(key);
            else answered.current.set(key, Date.now());
            void bridge.answerPrompt(id, a).catch(() => {});
            setPrompts((q) => q.filter((x) => x.promptId !== id));
          }}
        />
      )}
      {update && <UpdateNotice info={update} onDismiss={() => setUpdate(null)} />}
      {launchpad && (
        <Suspense fallback={null}>
          <LaunchpadView
            tabs={tabs}
            onClose={() => setLaunchpad(false)}
            onJump={(id) => {
              setActive(id);
              const x = tabsRef.current.find((t) => t.id === id);
              if (x?.restore && x.target) void connect(x.id, x.target, x.restorePath);
            }}
            onOpenRepo={(target, path) => {
              const open = tabsRef.current.find((x) => x.target === target && (x.info?.root ?? x.restorePath) === path);
              if (open) return setActive(open.id);
              const cur = tabsRef.current.find((x) => x.id === active);
              const id = cur && !cur.target && cur.phase === "connect" && cur.conn === "idle" ? cur.id : addTab(cur?.id);
              void connect(id, target, path);
            }}
            onOpenWorkspace={openWorkspace}
          />
        </Suspense>
      )}
      {settings && (
        <Suspense fallback={null}>
          <SettingsDialog section={settings} themePref={theme.pref} onTheme={theme.set} onUpdate={setUpdate} onClose={() => setSettings(null)} />
        </Suspense>
      )}
      <TourHost enabled={!demo || isDemo("tour", "tour-connect")} />
      <GlobalNotices />
      <TooltipLayer />
    </div>
  );
}
