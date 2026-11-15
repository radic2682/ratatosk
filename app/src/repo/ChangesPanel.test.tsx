// Ctrl+Enter commits, but never while a Korean IME is still composing.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLang } from "../i18n";
import type { RepoInfo, Status } from "../protocol";
import { ChangesPanel } from "./ChangesPanel";
import type { RepoApi } from "./useRepo";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const status: Status = {
  branch: "main",
  upstream: null,
  ahead: 0,
  behind: 0,
  staged: [{ path: "a.txt", oldPath: null, kind: "modified", added: 1, removed: 0 }],
  unstaged: [],
  operation: null,
};
const info: RepoInfo = { root: "/r", name: "r", headBranch: "main", headSha: "abc", commitCount: 1, fileCount: 1, watchMode: "inotify" };

let root: Root;
let host: HTMLDivElement;
let run: ReturnType<typeof vi.fn>;

beforeEach(() => {
  sessionStorage.clear();
  setLang("ko");
  host = document.createElement("div");
  document.body.appendChild(host);
  run = vi.fn(async () => true);
  const api = { status, info, headRow: null, get: () => undefined, loadedRows: () => [], toast: vi.fn(), flash: { paths: new Set<string>(), nonce: 0 }, run, readError: vi.fn() } as unknown as RepoApi;
  root = createRoot(host);
  act(() => root.render(<ChangesPanel api={api} sessionId="s1" offline={false} draftKey="test" onHistory={() => {}} onBlame={() => {}} />));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const ctrlEnter = (el: Element, isComposing: boolean) =>
  act(() => {
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, isComposing, bubbles: true }));
  });

describe("commit box", () => {
  it("ignores Ctrl+Enter during IME composition", () => {
    const input = host.querySelector<HTMLInputElement>('input[aria-label="커밋 메시지"]')!;
    type(input, "한글 커밋");
    ctrlEnter(input, true);
    expect(run).not.toHaveBeenCalled();
  });

  it("commits on Ctrl+Enter once composition ends", () => {
    const input = host.querySelector<HTMLInputElement>('input[aria-label="커밋 메시지"]')!;
    type(input, "한글 커밋");
    ctrlEnter(input, false);
    expect(run).toHaveBeenCalledWith({ type: "commit", message: "한글 커밋", amend: false, signOff: false, noVerify: false, sign: null }, expect.any(String));
  });

  it("keeps the typed message as a draft across remounts", () => {
    type(host.querySelector<HTMLInputElement>('input[aria-label="커밋 메시지"]')!, "draft text");
    act(() => root.unmount());
    root = createRoot(host);
    const api = { status, info, headRow: null, get: () => undefined, loadedRows: () => [], toast: vi.fn(), flash: { paths: new Set<string>(), nonce: 0 }, run, readError: vi.fn() } as unknown as RepoApi;
    act(() => root.render(<ChangesPanel api={api} sessionId="s1" offline={false} draftKey="test" onHistory={() => {}} onBlame={() => {}} />));
    expect(host.querySelector<HTMLInputElement>('input[aria-label="커밋 메시지"]')!.value).toBe("draft text");
  });

  it("does not commit with an empty message", () => {
    const input = host.querySelector<HTMLInputElement>('input[aria-label="커밋 메시지"]')!;
    ctrlEnter(input, false);
    expect(run).not.toHaveBeenCalled();
  });
});
