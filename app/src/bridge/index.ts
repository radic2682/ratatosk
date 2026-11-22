import { LOCAL_TARGET } from "../protocol";
import type { Request, Response, ResponseOf } from "../protocol";
import { createTauriBridge } from "./tauri";
import type { Bridge, ConnectionPayload, ProgressPayload, RepoEventPayload, TerminalPayload, Unlisten } from "./types";
import { toRpcError } from "./types";

export * from "./types";

export const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

// The mock (browser dev and tests) loads as its own chunk, so the app bundle doesn't carry it.
const raw: Bridge = isTauri ? createTauriBridge() : (await import("./mock")).createMockBridge();
const live = new Set<string>();

// ───────────── example repo (예제 저장소로 둘러보기) ─────────────
// A second mock instance, loaded on first use from the same lazy chunk, serves the built-in
// example repo next to real sessions. Its session ids carry a prefix so every per-session call
// is routed to it; nothing it does touches ssh or the network.

/** The connect target of the example repo. Never a valid ssh target (see isSshTarget). */
export const DEMO_TARGET = "ratatosk:example";
/** Repo the example session opens. */
export const DEMO_REPO = "~/projects/ratatosk";
const DEMO_PREFIX = "example:";
export const isDemoSession = (sessionId: string | undefined | null) => !!sessionId && sessionId.startsWith(DEMO_PREFIX);
/** A fresh session id for a connect, made by the caller so a cancel can name an attempt before it finishes. */
export const newSessionId = (target: string | undefined | null) => (isDemoTarget(target) ? DEMO_PREFIX : "") + crypto.randomUUID();
export const isDemoTarget = (target: string | undefined | null) => target === DEMO_TARGET;
/** This computer (no ssh): see LOCAL_TARGET in protocol.ts. */
export { LOCAL_TARGET };
export const isLocalTarget = (target: string | undefined | null) => target?.trim() === LOCAL_TARGET;

const demoL = {
  repo: new Set<(p: RepoEventPayload) => void>(),
  progress: new Set<(p: ProgressPayload) => void>(),
  connection: new Set<(p: ConnectionPayload) => void>(),
  terminal: new Set<(p: TerminalPayload) => void>(),
};
let demoBridge: Promise<Bridge> | null = null;

function loadDemo(): Promise<Bridge> {
  demoBridge ??= import("./mock").then(({ createMockBridge }) => {
    const b = createMockBridge({ demo: true });
    const out = (id: string) => DEMO_PREFIX + id;
    b.onRepoEvent((p) => demoL.repo.forEach((f) => f({ ...p, sessionId: out(p.sessionId) })));
    b.onProgress((p) => demoL.progress.forEach((f) => f({ ...p, sessionId: out(p.sessionId) })));
    b.onConnection((p) => demoL.connection.forEach((f) => f({ ...p, sessionId: out(p.sessionId) })));
    b.onTerminal((p) => demoL.terminal.forEach((f) => f({ ...p, terminalId: out(p.terminalId) })));
    return b;
  });
  return demoBridge;
}
const inner = (sessionId: string) => sessionId.slice(DEMO_PREFIX.length);
function both<T>(set: Set<(p: T) => void>, rawOn: (cb: (p: T) => void) => Unlisten) {
  return (cb: (p: T) => void): Unlisten => {
    set.add(cb);
    const off = rawOn(cb);
    return () => {
      set.delete(cb);
      off();
    };
  };
}

/** The bridge, with the open sessions tracked so a page reload can close them first. */
export const bridge: Bridge = {
  ...raw,
  kind: raw.kind,
  async connect(target, mode, viewAccount, sessionId) {
    if (isDemoTarget(target)) {
      const r = await (await loadDemo()).connect(target, undefined, undefined, sessionId && isDemoSession(sessionId) ? inner(sessionId) : undefined);
      return { ...r, sessionId: DEMO_PREFIX + r.sessionId };
    }
    const r = await raw.connect(target, mode, viewAccount, sessionId);
    live.add(r.sessionId);
    return r;
  },
  async disconnect(sessionId) {
    if (isDemoSession(sessionId)) return (await loadDemo()).disconnect(inner(sessionId));
    live.delete(sessionId);
    return raw.disconnect(sessionId);
  },
  async rpc(sessionId, req, clientId) {
    if (isDemoSession(sessionId)) return (await loadDemo()).rpc(inner(sessionId), req, clientId);
    return raw.rpc(sessionId, req, clientId);
  },
  async cancel(sessionId, clientId) {
    if (isDemoSession(sessionId)) return (await loadDemo()).cancel(inner(sessionId), clientId);
    return raw.cancel(sessionId, clientId);
  },
  onRepoEvent: both(demoL.repo, raw.onRepoEvent),
  onProgress: both(demoL.progress, raw.onProgress),
  onConnection: both(demoL.connection, raw.onConnection),
  // The example repo's terminal is the mock's pretend shell: never ssh.
  async terminalOpen(target, cwd, cols, rows) {
    if (isDemoTarget(target)) return { terminalId: DEMO_PREFIX + (await (await loadDemo()).terminalOpen(target, cwd, cols, rows)).terminalId };
    return raw.terminalOpen(target, cwd, cols, rows);
  },
  async terminalWrite(id, data) {
    if (isDemoSession(id)) return (await loadDemo()).terminalWrite(inner(id), data);
    return raw.terminalWrite(id, data);
  },
  async terminalResize(id, cols, rows) {
    if (isDemoSession(id)) return (await loadDemo()).terminalResize(inner(id), cols, rows);
    return raw.terminalResize(id, cols, rows);
  },
  async terminalClose(id) {
    if (isDemoSession(id)) return (await loadDemo()).terminalClose(inner(id));
    return raw.terminalClose(id);
  },
  onTerminal: both(demoL.terminal, raw.onTerminal),
};

/** Disconnects every session this page opened (before reloading after a crash). */
export async function disconnectAll(): Promise<void> {
  const ids = [...live];
  live.clear();
  await Promise.allSettled(ids.map((id) => raw.disconnect(id)));
}

/** rpc with the response type narrowed; throws RpcError when the shape is unexpected. */
export async function call<T extends Response["type"]>(
  sessionId: string,
  req: Request,
  expect: T,
  clientId?: string,
): Promise<ResponseOf<T>> {
  let res: Response;
  try {
    res = await bridge.rpc(sessionId, req, clientId);
  } catch (e) {
    throw toRpcError(e);
  }
  if (res.type !== expect) {
    throw { code: "internal", message: `unexpected response: ${res.type} (expected ${expect})` };
  }
  return res as ResponseOf<T>;
}
