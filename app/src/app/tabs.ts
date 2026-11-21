import type { HelloMsg, RepoInfo } from "../protocol";
import type { ForgeRepo } from "../forge/api";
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
