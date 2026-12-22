import type { HelloMsg, RepoInfo } from "../protocol";
import type { ForgeRepo } from "../forge/api";
import type { TabView } from "../core/viewMode";
import { isDemoTarget, isLocalTarget, type ConnectionState, type HostEntry } from "../bridge";
import { t } from "../i18n";

export type Phase = "connect" | "picker" | "repo";

export interface Tab {
  id: string;
  phase: Phase;
  /** ssh target (alias or user@host:port) once chosen. */
  target?: string;
  hostLabel?: string;
  sessionId?: string;
  hello?: HelloMsg;
  conn: ConnectionState | "idle";
  connDetail?: string | null;
  latencyMs?: number | null;
  /** The server stopped answering pings (not yet a disconnect). */
  stalled?: boolean;
  /** Last connect error, shown on the connect screen. */
  error?: string;
  /** Repo to open right after connecting (recent list / reconnect). */
  pendingRepo?: string;
  /** Repository picked on the connect screen: the repo picker opens its Clone dialog with it once connected. */
  pendingClone?: ForgeRepo;
  info?: RepoInfo;
  pickerPath?: string;
  /** The built-in example repo (no server, labelled 예제). */
  demo?: boolean;
  /** Restored from the last session and waiting for a click to reconnect. */
  restore?: boolean;
  /** Repo a restored tab reopens once it reconnects. */
  restorePath?: string;
  /** When the tab was added (not set for the first tab): its chip slides into the tab strip. */
  born?: number;
  /** Opened from another repo tab (submodule, worktree): shows the repo frame while opening, and closing it goes back there. */
  openedFrom?: string;
  /** A forge repository shown read-only from the app's bare copy ("그래프로 열기"). Such a tab is not remembered. */
  view?: TabView;
  /** The view's first step is running: cloning or fetching the copy, before the local session opens. */
  viewSync?: boolean;
  /** Repository the "어디에 Clone할까요?" chooser opens with (from a read-only tab's Clone button). */
  choosePlace?: ForgeRepo;
}

let n = 0;
export const newTab = (): Tab => ({ id: `t${++n}`, phase: "connect", conn: "idle" });

export function hostLabel(target: string, hosts: HostEntry[]): string {
  if (isDemoTarget(target)) return t("예제");
  if (isLocalTarget(target)) return t("이 컴퓨터");
  const h = hosts.find((x) => x.alias === target);
  if (h?.proxyJump) return `${h.proxyJump} → ${h.alias}`;
  return target;
}

export function hostAddress(h: HostEntry): string {
  const host = h.hostname ?? h.alias;
  return `${h.user ? h.user + "@" : ""}${host}${h.port ? ":" + h.port : ""}`;
}

/**
 * Where a tab goes when its connect is cancelled: an open repository or folder list stays, offline; a
 * restored tab waits for a click again and keeps its repository; any other goes back to the connect screen.
 */
export function cancelledTab(tab: Tab): Partial<Tab> {
  if (tab.phase !== "connect") return { conn: "closed", pendingRepo: undefined, viewSync: false };
  return { conn: "idle", connDetail: null, error: undefined, pendingRepo: undefined, pendingClone: undefined, view: undefined, viewSync: false, restore: !!tab.restorePath };
}

/**
 * Where a tab goes when its connect fails: the connect screen says why and can try again; an open
 * repository or folder list stays, offline, with the reason on its banner.
 */
export const failedTab =
  (message: string) =>
  (tab: Tab): Partial<Tab> => {
    const rest = { viewSync: false, pendingRepo: tab.view ? undefined : tab.pendingRepo };
    return tab.phase === "connect" ? { ...rest, conn: "idle", error: message, connDetail: null } : { ...rest, conn: "closed", connDetail: message };
  };

/** Applies a patch to one tab; returns the same array when nothing changed (so React skips the render). */
export function patchTabs(ts: Tab[], id: string, p: Partial<Tab> | ((t: Tab) => Partial<Tab>)): Tab[] {
  let changed = false;
  const next = ts.map((t) => {
    if (t.id !== id) return t;
    const d = typeof p === "function" ? p(t) : p;
    if ((Object.keys(d) as (keyof Tab)[]).every((k) => Object.is(t[k], d[k]))) return t;
    changed = true;
    return { ...t, ...d };
  });
  return changed ? next : ts;
}
