// Connecting a server again with another login's token, and the repository list after a change.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CloneRepoList } from "../app/CloneRepoList";
import { setLang } from "../i18n";
import { AccountsSettings } from "./AccountsSettings";
import { forge, setForgeApi, type Account, type ForgeApi, type ForgeRepo } from "./api";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const repo = (fullName: string): ForgeRepo => ({ fullName, description: null, private: false, fork: false, archived: false, sshUrl: "", httpsUrl: "", updatedAt: "2026-11-01T00:00:00Z", webUrl: "" });

let root: Root;
let host: HTMLDivElement;
let account: Account;
let nextLogin: string;

beforeEach(() => {
  setLang("ko");
  account = { id: "a1", kind: "github", baseUrl: "https://github.com", login: "jun", hosts: [] };
  nextLogin = "mina";
  const api: Partial<ForgeApi> = {
    accounts: async () => [account],
    addAccount: async () => (account = { ...account, login: nextLogin }),
    listRepos: vi.fn(async () => [repo(`${account.login}/notes`)]),
  };
  setForgeApi(api as ForgeApi);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  setForgeApi(null);
});

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
const button = (text: string) => [...host.querySelectorAll("button")].find((b) => b.textContent === text)!;

async function renew() {
  act(() => button("계정 연결").click());
  const token = host.querySelector<HTMLInputElement>("#acct-token")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(token, "new-token");
    token.dispatchEvent(new Event("input", { bubbles: true }));
  });
  act(() => button("연결").click());
  await settle();
}

describe("accounts", () => {
  it("says which login a new token replaced", async () => {
    act(() => root.render(<AccountsSettings />));
    await settle();
    await renew();
    expect(host.querySelector(".acct-replaced")?.textContent).toContain("jun@github.com 대신 mina@github.com"); // release-scan-allow
  });

  it("says nothing when the same login's token is renewed", async () => {
    nextLogin = "jun";
    act(() => root.render(<AccountsSettings />));
    await settle();
    await renew();
    expect(host.querySelector(".acct-replaced")).toBeNull();
  });

  it("the repository list is read again when an account changes", async () => {
    act(() => root.render(<CloneRepoList accounts={[account]} disabled={false} onPick={() => {}} />));
    await settle();
    expect(host.textContent).toContain("jun/notes");
    await act(async () => void (await forge.addAccount("github", "https://github.com", "t", [])));
    await settle();
    expect(host.textContent).toContain("mina/notes");
    expect(host.textContent).not.toContain("jun/notes");
  });
});
