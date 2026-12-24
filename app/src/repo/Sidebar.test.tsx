// QA regression: the sidebar's "new branch" button must not hand its click event to the
// handler (RepoView's newBranch(start) took the event as a start sha and crashed).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLang } from "../i18n";
import type { Refs } from "../protocol";
import { Sidebar, type SidebarProps } from "./Sidebar";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const refs: Refs = {
  head: "main",
  local: [{ name: "main", sha: "a".repeat(40), isHead: true, upstream: null, ahead: 0, behind: 0, color: 0 }],
  remotes: [],
  tags: [],
  stashes: [],
};

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  setLang("ko");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("Sidebar", () => {
  it("calls onNewBranch without arguments", () => {
    const onNewBranch = vi.fn();
    const noop = () => {};
    const p: SidebarProps = {
      refs,
      hostLabel: "dev@example.com",
      conn: "ok",
      latency: 3,
      themePref: "system",
      onHeadMenu: () => {},
    onTheme: noop,
      onUpdate: noop,
      onSelectSha: noop,
      onCheckout: noop,
      onStash: noop,
      onNewBranch,
      onSearch: noop,
      onRepoMenu: noop,
      onBranchMenu: noop,
      onTagMenu: noop,
      onStashMenu: noop,
      onRemoteMenu: noop,
      onAddRemote: noop,
      onClearStashes: noop,
      hidden: [],
      solo: [],
      onClearFilter: noop,
      offline: false,
    };
    act(() => root.render(<Sidebar {...p} />));
    const btn = host.querySelector<HTMLButtonElement>('[data-tip="새 브랜치"]');
    expect(btn).not.toBeNull();
    act(() => btn!.click());
    expect(onNewBranch).toHaveBeenCalledTimes(1);
    expect(onNewBranch.mock.calls[0]).toEqual([]);
  });
});
