import type { Request, Response, ResponseOf } from "../protocol";
import { createTauriBridge } from "./tauri";
import type { Bridge, ConnectionPayload, ProgressPayload, RepoEventPayload, Unlisten } from "./types";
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
export const DEMO_TARGET = "strata:example";
/** Repo the example session opens. */
export const DEMO_REPO = "~/projects/strata";
const DEMO_PREFIX = "example:";
export const isDemoSession = (sessionId: string | undefined | null) => !!sessionId && sessionId.startsWith(DEMO_PREFIX);
export const isDemoTarget = (target: string | undefined | null) => target === DEMO_TARGET;

const demoL = {
  repo: new Set<(p: RepoEventPayload) => void>(),
  progress: new Set<(p: ProgressPayload) => void>(),
  connection: new Set<(p: ConnectionPayload) => void>(),
};
let demoBridge: Promise<Bridge> | null = null;

function loadDemo(): Promise<Bridge> {
  demoBridge ??= import("./mock").then(({ createMockBridge }) => {
    const b = createMockBridge({ demo: true });
    const out = (id: string) => DEMO_PREFIX + id;
    b.onRepoEvent((p) => demoL.repo.forEach((f) => f({ ...p, sessionId: out(p.sessionId) })));
    b.onProgress((p) => demoL.progress.forEach((f) => f({ ...p, sessionId: out(p.sessionId) })));
    b.onConnection((p) => demoL.connection.forEach((f) => f({ ...p, sessionId: out(p.sessionId) })));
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
  async connect(target) {
    if (isDemoTarget(target)) {
      const r = await (await loadDemo()).connect(target);
      return { ...r, sessionId: DEMO_PREFIX + r.sessionId };
    }
    const r = await raw.connect(target);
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
