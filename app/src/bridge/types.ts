import type { Event, HelloMsg, Request, Response, RpcError } from "../protocol";

/** One `Host` entry from ~/.ssh/config (no wildcards). */
export interface HostEntry {
  alias: string;
  hostname?: string | null;
  user?: string | null;
  port?: number | null;
  proxyJump?: string | null;
}

export interface ConnectResult {
  sessionId: string;
  hello: HelloMsg;
}

export interface RepoEventPayload {
  sessionId: string;
  event: Event;
}

export interface ProgressPayload {
  sessionId: string;
  requestId: number;
  /** The UI's own id for the request, when it gave one to rpc. */
  clientId?: string | null;
  line: string;
}

export interface PromptClosedPayload {
  promptId: string;
}

/**
 * `notice`: information only (ssh's askpass hint `none`, e.g. a login banner): nothing to type,
 * dismissing answers null and does not cancel the login. `confirm`: a yes/no question (hint
 * `confirm`): answer "yes" or null.
 */
export type PromptKind = "password" | "otp" | "hostKey" | "passphrase" | "other" | "notice" | "confirm";

export interface PromptPayload {
  promptId: string;
  /** The connection attempt that asks (the id given to `connect`). */
  sessionId?: string;
  sessionTarget: string;
  kind: PromptKind;
  text: string;
  secret: boolean;
}

export type ConnectionState = "connecting" | "uploading" | "ready" | "closed";

export interface ConnectionPayload {
  sessionId: string;
  state: ConnectionState;
  detail?: string | null;
  latencyMs?: number | null;
}

export interface UpdateInfo {
  available: boolean;
  version?: string | null;
  notes?: string | null;
}

export interface UpdateProgress {
  downloaded: number;
  total?: number | null;
  done?: boolean;
}

export interface PlatformInfo {
  os: "windows" | "macos" | "linux";
  arch: string;
  /** "overlay": macOS draws traffic lights over the page; keep trafficLightInset px free at the left. */
  titleBar: "custom" | "overlay";
  trafficLightInset: number;
}

/** `ratatosk://terminal`: output (base64 bytes) or the final exit. */
export interface TerminalPayload {
  terminalId: string;
  data?: string;
  exit?: { code: number | null };
}

export type ConnectMode = "auto" | "agent" | "agentless";

export type WindowAction = "minimize" | "toggleMaximize" | "close";

export type Unlisten = () => void;

export interface Bridge {
  readonly kind: "tauri" | "mock";
  listHosts(): Promise<HostEntry[]>;
  /**
   * `mode`: auto (default) tries the agent and falls back; agent never falls back; agentless never uploads.
   * `viewAccount`: only for this computer, a read-only view of that forge account's repository: the
   * backend gives git the account's credentials for fetching file contents (they never reach the UI).
   * `sessionId`: an id chosen by the caller (the result carries it); `disconnect` with it cancels the
   * attempt while it is still connecting.
   */
  connect(target: string, mode?: ConnectMode, viewAccount?: string, sessionId?: string): Promise<ConnectResult>;
  disconnect(sessionId: string): Promise<void>;
  /** Rejects with an RpcError-shaped value (normalize with `toRpcError`). */
  rpc(sessionId: string, req: Request, clientId?: string): Promise<Response>;
  /** Best effort: stops a streaming request the UI tagged with this clientId. */
  cancel(sessionId: string, clientId: string): Promise<void>;
  answerPrompt(promptId: string, answer: string | null): Promise<void>;
  windowControl(action: WindowAction): Promise<void>;
  /** Calls back with the window's maximized state now and whenever it changes. */
  onMaximizedChange(cb: (maximized: boolean) => void): Unlisten;
  platform(): Promise<PlatformInfo>;
  /** Language for backend messages; null follows the OS. */
  setLanguage(lang: "ko" | "en" | null): Promise<void>;
  /** UI zoom (1 = 100%) through the webview, so text and canvases render at the new pixel ratio. */
  setZoom(scale: number): Promise<void>;
  /** Versions, ssh and the log tail, for "copy diagnostics". */
  diagnostics(): Promise<string>;
  /** Opens the repo in VS Code over Remote-SSH (`code --remote ssh-remote+<target> <path>`). */
  openInVscode(target: string, path: string): Promise<void>;
  checkUpdate(): Promise<UpdateInfo>;
  /** Downloads and installs; the app restarts when it finishes. */
  installUpdate(): Promise<void>;
  onUpdateProgress(cb: (p: UpdateProgress) => void): Unlisten;

  onRepoEvent(cb: (p: RepoEventPayload) => void): Unlisten;
  onProgress(cb: (p: ProgressPayload) => void): Unlisten;
  onPrompt(cb: (p: PromptPayload) => void): Unlisten;
  /** The prompt was answered or abandoned elsewhere (ssh gave up, timed out). */
  onPromptClosed(cb: (p: PromptClosedPayload) => void): Unlisten;
  onConnection(cb: (p: ConnectionPayload) => void): Unlisten;

  /** An interactive login shell on `target`, in `cwd` (docs/spec.md, Terminal). */
  terminalOpen(target: string, cwd: string, cols: number, rows: number): Promise<{ terminalId: string }>;
  /** `data`: base64 bytes (user input). */
  terminalWrite(terminalId: string, data: string): Promise<void>;
  terminalResize(terminalId: string, cols: number, rows: number): Promise<void>;
  terminalClose(terminalId: string): Promise<void>;
  onTerminal(cb: (p: TerminalPayload) => void): Unlisten;
}

const CODES = new Set([
  "noRepo",
  "notARepo",
  "notFound",
  "gitFailed",
  "conflict",
  "badRequest",
  "cancelled",
  "internal",
  "disconnected",
]);

/** Whatever a rejected bridge call throws, turn it into an RpcError. */
export function toRpcError(e: unknown): RpcError {
  if (e && typeof e === "object") {
    const o = e as Record<string, unknown>;
    if (typeof o.message === "string" && typeof o.code === "string" && CODES.has(o.code)) {
      return { code: o.code as RpcError["code"], message: o.message };
    }
    if (o.error && typeof o.error === "object") return toRpcError(o.error);
    if (typeof o.message === "string") return { code: "internal", message: o.message };
  }
  if (typeof e === "string") {
    try {
      const parsed = JSON.parse(e);
      if (parsed && typeof parsed === "object") return toRpcError(parsed);
    } catch {
      /* plain text */
    }
    return { code: "internal", message: e };
  }
  return { code: "internal", message: String(e) };
}
