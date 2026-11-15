import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { Request, Response } from "../protocol";
import type {
  Bridge,
  ConnectionPayload,
  ConnectResult,
  HostEntry,
  ProgressPayload,
  PromptClosedPayload,
  PromptPayload,
  RepoEventPayload,
  Unlisten,
  UpdateInfo,
  UpdateProgress,
  WindowAction,
} from "./types";

/** `listen` is async; return a sync unlisten that also works before it resolves. */
function subscribe<T>(event: string, cb: (p: T) => void): Unlisten {
  let un: UnlistenFn | null = null;
  let dead = false;
  listen<T>(event, (e) => cb(e.payload))
    .then((fn) => {
      if (dead) fn();
      else un = fn;
    })
    .catch((e) => console.warn(`listen ${event} failed`, e));
  return () => {
    dead = true;
    un?.();
  };
}

export function createTauriBridge(): Bridge {
  return {
    kind: "tauri",
    listHosts: () => invoke<HostEntry[]>("list_hosts"),
    connect: (target) => invoke<ConnectResult>("connect", { target }),
    disconnect: (sessionId) => invoke<void>("disconnect", { sessionId }),
    rpc: (sessionId, req: Request, clientId?: string) => invoke<Response>("rpc", clientId ? { sessionId, req, clientId } : { sessionId, req }),
    cancel: (sessionId, clientId) => invoke<void>("cancel", { sessionId, clientId }),
    answerPrompt: (promptId, answer) => invoke<void>("answer_prompt", { promptId, answer }),
    windowControl: (action: WindowAction) => invoke<void>("window_control", { action }),
    setLanguage: (lang) => invoke<void>("set_language", { lang }),
    setZoom: async (scale) => {
      const { getCurrentWebview } = await import("@tauri-apps/api/webview");
      try {
        await getCurrentWebview().setZoom(scale);
        document.documentElement.style.removeProperty("zoom");
      } catch (e) {
        // Without the webview-zoom permission (an older build), fall back to CSS zoom;
        // the graph canvas multiplies its pixel ratio by it.
        document.documentElement.style.setProperty("zoom", String(scale));
        console.warn("webview zoom unavailable, using CSS zoom", e);
      }
    },
    diagnostics: () => invoke<string>("diagnostics"),
    openInVscode: (target, path) => invoke<void>("open_in_vscode", { target, path }),
    checkUpdate: () => invoke<UpdateInfo>("check_update"),
    installUpdate: () => invoke<void>("install_update"),
    onUpdateProgress: (cb) => subscribe<UpdateProgress>("strata://update-progress", cb),
    onRepoEvent: (cb) => subscribe<RepoEventPayload>("strata://repo-event", cb),
    onProgress: (cb) => subscribe<ProgressPayload>("strata://progress", cb),
    onPrompt: (cb) => subscribe<PromptPayload>("strata://prompt", cb),
    onPromptClosed: (cb) => subscribe<PromptClosedPayload>("strata://prompt-closed", cb),
    onConnection: (cb) => subscribe<ConnectionPayload>("strata://connection", cb),
  };
}
