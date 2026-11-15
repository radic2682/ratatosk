import type { Request, Response, ResponseOf } from "../protocol";
import { createTauriBridge } from "./tauri";
import type { Bridge } from "./types";
import { toRpcError } from "./types";

export * from "./types";

export const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

// The mock (browser dev and tests) loads as its own chunk, so the app bundle doesn't carry it.
const raw: Bridge = isTauri ? createTauriBridge() : (await import("./mock")).createMockBridge();
const live = new Set<string>();

/** The bridge, with the open sessions tracked so a page reload can close them first. */
export const bridge: Bridge = {
  ...raw,
  kind: raw.kind,
  async connect(target) {
    const r = await raw.connect(target);
    live.add(r.sessionId);
    return r;
  },
  async disconnect(sessionId) {
    live.delete(sessionId);
    return raw.disconnect(sessionId);
  },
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
