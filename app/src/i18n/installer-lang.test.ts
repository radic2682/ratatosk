// First-run language order: saved choice, then the language picked in the setup window
// (window.__RATATOSK_INSTALLER_LANG__, injected by app/src-tauri/src/locale.rs), then the OS.
import { afterEach, describe, expect, it, vi } from "vitest";

type G = { __RATATOSK_INSTALLER_LANG__?: string };

async function freshLang() {
  vi.resetModules();
  return (await import(".")).getLang();
}

afterEach(() => {
  delete (globalThis as G).__RATATOSK_INSTALLER_LANG__;
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("first-run language", () => {
  it("follows the installer language over the OS language", async () => {
    vi.spyOn(navigator, "language", "get").mockReturnValue("ko-KR");
    (globalThis as G).__RATATOSK_INSTALLER_LANG__ = "en";
    expect(await freshLang()).toBe("en");
  });

  it("keeps a saved choice over the installer language", async () => {
    (globalThis as G).__RATATOSK_INSTALLER_LANG__ = "en";
    localStorage.setItem("ratatosk.lang", "ko");
    expect(await freshLang()).toBe("ko");
  });

  it("falls back to the OS language without an installer language", async () => {
    vi.spyOn(navigator, "language", "get").mockReturnValue("en-US");
    expect(await freshLang()).toBe("en");
    vi.spyOn(navigator, "language", "get").mockReturnValue("ko");
    expect(await freshLang()).toBe("ko");
  });

  it("ignores anything but ko or en", async () => {
    vi.spyOn(navigator, "language", "get").mockReturnValue("ko");
    (globalThis as G).__RATATOSK_INSTALLER_LANG__ = "<script>";
    expect(await freshLang()).toBe("ko");
  });
});
