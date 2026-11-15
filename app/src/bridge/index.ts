import type { Request, Response, ResponseOf } from "../protocol";
import { createMockBridge } from "./mock";
import { createTauriBridge } from "./tauri";
import type { Bridge } from "./types";
import { toRpcError } from "./types";

export * from "./types";

export const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export const bridge: Bridge = isTauri ? createTauriBridge() : createMockBridge();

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
