// AI commit messages bridge. Requests run in the Rust backend (app/src-tauri/src/ai); the UI
// never sees the API key. Opt-in: nothing here sends anything until a provider is set in
// 설정 → AI and the user agreed once to what is sent where. In the browser and in tests a mock
// stands in (no network).
import { isTauri } from "../bridge";

export type Provider = "none" | "anthropic" | "openai";

export interface AiSettings {
  provider: Provider;
  model: string;
  baseUrl: string;
  confirm: boolean;
  /** Normalized endpoint requests go to; empty when not usable yet. */
  endpoint: string;
  hasKey: boolean;
  /** The next request asks first (never agreed, endpoint changed, or `confirm`). */
  needsAck: boolean;
  ready: boolean;
  defaultModel: string;
  models: string[];
}

export type AiErrorCode =
  | "notConfigured"
  | "consent"
  | "auth"
  | "forbidden"
  | "notFound"
  | "rateLimited"
  | "overloaded"
  | "network"
  | "timeout"
  | "invalid"
  | "tooLarge"
  | "refused"
  | "server"
  | "storage"
  | "cancelled";

export interface AiError {
  code: AiErrorCode;
  message: string;
  /** The server's own text (key scrubbed): untrusted, shown as text under 자세히. */
  detail?: string;
  retryAfter?: number;
}

export interface AiApi {
  settings(): Promise<AiSettings>;
  save(provider: Provider, model: string, baseUrl: string, confirm: boolean): Promise<AiSettings>;
  /** Empty key deletes the stored one. */
  setKey(key: string): Promise<AiSettings>;
  acknowledge(): Promise<AiSettings>;
  test(): Promise<string>;
  /** Streams pieces to `onDelta`; resolves with the whole text. */
  generate(requestId: string, system: string, prompt: string, onDelta: (d: string) => void): Promise<string>;
  cancel(requestId: string): Promise<void>;
}

async function tauriApi(): Promise<AiApi> {
  const { invoke } = await import("@tauri-apps/api/core");
  const { listen } = await import("@tauri-apps/api/event");
  return {
    settings: () => invoke("ai_settings"),
    save: (provider, model, baseUrl, confirm) => invoke("ai_save", { provider, model, baseUrl, confirm }),
    setKey: (key) => invoke("ai_set_key", { key }),
    acknowledge: () => invoke("ai_acknowledge"),
    test: () => invoke("ai_test"),
    async generate(requestId, system, prompt, onDelta) {
      const un = await listen<{ requestId: string; delta: string }>("ratatosk://ai", (e) => {
        if (e.payload.requestId === requestId) onDelta(e.payload.delta);
      });
      try {
        return await invoke<string>("ai_generate", { requestId, system, prompt });
      } finally {
        un();
      }
    },
    cancel: (requestId) => invoke("ai_cancel", { requestId }),
  };
}

let impl: Promise<AiApi> | null = null;
const get = () => (impl ??= isTauri ? tauriApi() : import("../bridge/mock/ai").then((m) => m.createMockAi()));

/** For tests: swap the implementation. */
export function setAiApi(api: AiApi | null) {
  impl = api ? Promise.resolve(api) : null;
}

const listeners = new Set<(s: AiSettings) => void>();
/** Settings changed in 설정 → AI: commit boxes update their button. */
export function onAiSettings(fn: (s: AiSettings) => void) {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}
const changed = (s: AiSettings) => {
  listeners.forEach((f) => f(s));
  return s;
};

export const ai: AiApi = {
  settings: async () => (await get()).settings(),
  save: async (...a) => changed(await (await get()).save(...a)),
  setKey: async (k) => changed(await (await get()).setKey(k)),
  acknowledge: async () => changed(await (await get()).acknowledge()),
  test: async () => (await get()).test(),
  generate: async (...a) => (await get()).generate(...a),
  cancel: async (id) => (await get()).cancel(id),
};

/** Whatever an AI call rejected with, as an AiError. */
export function toAiError(e: unknown): AiError {
  if (e && typeof e === "object" && typeof (e as AiError).code === "string" && typeof (e as AiError).message === "string") return e as AiError;
  if (typeof e === "string") {
    try {
      const v = JSON.parse(e);
      if (v && typeof v.code === "string") return v as AiError;
    } catch {
      /* plain text */
    }
    return { code: "server", message: e };
  }
  return { code: "server", message: e instanceof Error ? e.message : String(e) };
}

/** Host shown to the user ("api.anthropic.com", "localhost:11434"). */
export function endpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return endpoint;
  }
}
