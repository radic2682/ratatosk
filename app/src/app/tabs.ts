import type { HelloMsg, RepoInfo } from "../protocol";
import type { ConnectionState, HostEntry } from "../bridge";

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
  /** Last connect error, shown on the connect screen. */
  error?: string;
  /** Repo to open right after connecting (recent list / reconnect). */
  pendingRepo?: string;
  info?: RepoInfo;
  pickerPath?: string;
}

let n = 0;
export const newTab = (): Tab => ({ id: `t${++n}`, phase: "connect", conn: "idle" });

export function hostLabel(target: string, hosts: HostEntry[]): string {
  const h = hosts.find((x) => x.alias === target);
  if (h?.proxyJump) return `${h.proxyJump} → ${h.alias}`;
  return target;
}

export function hostAddress(h: HostEntry): string {
  const host = h.hostname ?? h.alias;
  return `${h.user ? h.user + "@" : ""}${host}${h.port ? ":" + h.port : ""}`;
}
