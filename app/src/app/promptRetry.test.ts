import { describe, expect, it } from "vitest";
import { LOCAL_TARGET, type PromptPayload } from "../bridge";
import { createPromptRetry } from "./promptRetry";

let n = 0;
const ask = (p: Partial<PromptPayload> = {}): PromptPayload => ({ promptId: `p${++n}`, sessionId: "s1", sessionTarget: "nas", kind: "password", text: "dev@nas's password:", secret: true, ...p });

describe("createPromptRetry", () => {
  it("sees the same question again in one attempt as a retry", () => {
    const r = createPromptRetry();
    expect(r.isRetry(ask())).toBe(false);
    r.answered(ask());
    expect(r.isRetry(ask())).toBe(true);
  });
  it("a new connection to the same host starts over", () => {
    const r = createPromptRetry();
    r.answered(ask());
    expect(r.isRetry(ask({ sessionId: "s2" }))).toBe(false);
  });
  it("a second hop and a second key are other questions", () => {
    const r = createPromptRetry();
    r.answered(ask({ text: "dev@jump's password:" }));
    expect(r.isRetry(ask())).toBe(false);
    r.answered(ask({ kind: "passphrase", text: "Enter passphrase for key 'a':" }));
    expect(r.isRetry(ask({ kind: "passphrase", text: "Enter passphrase for key 'b':" }))).toBe(false);
  });
  it("a cancelled question is not a retry later", () => {
    const r = createPromptRetry();
    r.answered(ask());
    r.cancelled(ask());
    expect(r.isRetry(ask())).toBe(false);
  });
  it("on this computer a later Fetch asks anew, a question that comes right back is a retry", () => {
    let now = 0;
    const r = createPromptRetry(() => now);
    const key = () => ask({ sessionTarget: LOCAL_TARGET, kind: "passphrase", text: "Enter passphrase for key 'a':" });
    r.answered(key());
    now = 2_000;
    expect(r.isRetry(key())).toBe(true);
    now = 30_000;
    expect(r.isRetry(key())).toBe(false);
  });
});
