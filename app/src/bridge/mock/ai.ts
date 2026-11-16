// Mock AI provider for the browser and tests: streams a canned commit message word by word.
// No network. #demo=ai starts with Anthropic set up and agreed to; #demo=ai-ask with consent
// still pending.
import type { AiApi, AiSettings, Provider } from "../../ai/api";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MODELS = ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"];

const ANSWER = "Keep the selected row in view after a fetch\n\nAnchor the scroll on the selected row.\nNew commits above it no longer push it away.";

export function createMockAi(): AiApi {
  const preset = typeof location !== "undefined" ? /demo=ai(-ask)?\b/.exec(location.hash) : null;
  let provider: Provider = preset ? "anthropic" : "none";
  let model = "";
  let baseUrl = "";
  let confirm = false;
  const keys = new Map<string, string>();
  let acked: string | null = preset && !preset[1] ? "anthropic https://api.anthropic.com" : null;
  if (preset) keys.set("anthropic@https://api.anthropic.com", "sk-mock");
  const running = new Set<string>();

  const endpoint = (): string => {
    if (provider === "none") return "";
    const raw = baseUrl.trim().replace(/\/+$/, "");
    if (!raw) return provider === "anthropic" ? "https://api.anthropic.com" : "";
    try {
      const u = new URL(raw.includes("://") ? raw : `https://${raw}`);
      if (u.protocol !== "https:" && !(u.protocol === "http:" && /^(localhost|127\.|10\.|192\.168\.)/.test(u.hostname))) return "";
      return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "").replace(/\/(chat\/completions|v1\/messages)$/, "")}`;
    } catch {
      return "";
    }
  };
  const keyId = () => `${provider}@${(() => {
    try {
      return new URL(endpoint()).origin;
    } catch {
      return "";
    }
  })()}`;
  const settings = (): AiSettings => {
    const ep = endpoint();
    const m = model || (provider === "anthropic" ? MODELS[0] : "");
    const hasKey = !!keys.get(keyId());
    return {
      provider,
      model: m,
      baseUrl,
      confirm,
      endpoint: ep,
      hasKey,
      needsAck: confirm || acked !== `${provider} ${ep}`,
      ready: !!ep && !!m && (hasKey || provider === "openai"),
      defaultModel: provider === "anthropic" ? MODELS[0] : "",
      models: provider === "anthropic" ? MODELS : [],
    };
  };

  return {
    async settings() {
      return settings();
    },
    async save(p, m, b, c) {
      await wait(60);
      provider = p;
      model = m.trim();
      baseUrl = b.trim();
      confirm = c;
      if (p !== "none" && baseUrl && !endpoint()) throw { code: "invalid", message: "The endpoint isn't valid." };
      return settings();
    },
    async setKey(k) {
      await wait(60);
      if (k.trim()) keys.set(keyId(), k.trim());
      else keys.delete(keyId());
      return settings();
    },
    async acknowledge() {
      acked = `${provider} ${endpoint()}`;
      return settings();
    },
    async test() {
      await wait(500);
      const s = settings();
      if (!s.ready) throw { code: "notConfigured", message: "No AI provider is set up." };
      if (s.model === "bad") throw { code: "notFound", message: "The endpoint or model wasn't found.", detail: "HTTP 404: model 'bad' not found" };
      return "OK";
    },
    async generate(id, _system, prompt, onDelta) {
      const s = settings();
      if (!s.ready) throw { code: "notConfigured", message: "No AI provider is set up." };
      if (acked !== `${provider} ${s.endpoint}`) throw { code: "consent", message: "Confirm before sending." };
      if (!prompt.trim()) throw { code: "invalid", message: "Nothing to send." };
      // Tests pick a failure by the model name (OpenAI-compatible providers take any name).
      if (s.model === "limit") throw { code: "rateLimited", message: "Too many requests.", retryAfter: 30 };
      if (s.model === "bad") throw { code: "notFound", message: "The endpoint or model wasn't found.", detail: "HTTP 404: model 'bad' not found" };
      if (s.model === "empty") return "";
      running.add(id);
      await wait(350);
      const words = ANSWER.split(/(?<=\s)/);
      let out = "";
      // "slow" gives a test time to press stop; "cut" fails halfway.
      const step = s.model === "slow" ? 250 : 28;
      for (const [i, w] of words.entries()) {
        if (!running.has(id)) throw { code: "cancelled", message: "Stopped." };
        if (s.model === "cut" && i === 4) {
          running.delete(id);
          throw { code: "network", message: "The connection was lost." };
        }
        out += w;
        onDelta(w);
        await wait(step);
      }
      running.delete(id);
      return out;
    },
    async cancel(id) {
      running.delete(id);
    },
  };
}
