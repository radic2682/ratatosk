// Tells a prompt that comes back after a wrong answer from a new question. ssh repeats the same text
// in the same connection attempt; another host, a second hop or a second key asks with other words,
// and connecting again is another attempt. Only the question is remembered, never the answer.
import { isLocalTarget, type PromptPayload } from "../bridge";

/**
 * This computer's session runs ssh again for every Fetch and Push, so the same question can be a new
 * one there; only one that comes right back is a retry.
 */
const LOCAL_WINDOW_MS = 10_000;

const keyOf = (p: PromptPayload) => `${p.sessionId ?? p.sessionTarget}\n${p.kind}\n${p.text}`;

export function createPromptRetry(now: () => number = Date.now) {
  const answered = new Map<string, number>();
  return {
    answered(p: PromptPayload) {
      answered.set(keyOf(p), now());
    },
    cancelled(p: PromptPayload) {
      answered.delete(keyOf(p));
    },
    isRetry(p: PromptPayload): boolean {
      if (p.kind === "hostKey") return false;
      const at = answered.get(keyOf(p));
      return at !== undefined && (!isLocalTarget(p.sessionTarget) || now() - at < LOCAL_WINDOW_MS);
    },
  };
}
