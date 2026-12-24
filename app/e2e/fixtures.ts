// Shared helpers for the browser suite. Every test gets a fresh page with:
//  - `window.__RATATOSK_E2E__ = true` (mock bridge: no timer-driven server changes, fixed delays),
//  - a fixed clock (relative dates stay the same),
//  - empty storage, except what a test seeds with `prefs`/`storage`.
import { test as base, expect, type Locator, type Page } from "@playwright/test";

export const NOW = new Date("2026-11-15T10:00:00+09:00");

export interface OpenOptions {
  /** Extra hash flags, e.g. "dark", "photos", "update". */
  flags?: string[];
  /** localStorage entries to seed before the app boots (values JSON-encoded unless strings). */
  storage?: Record<string, unknown>;
  /** Wait for this state after load. Default depends on the preset. */
  waitFor?: "repo" | "connect" | "picker" | "none";
  /** Keep the tour off (default true). */
  noTour?: boolean;
}

/** Presets that land in the repo view. */
const REPO_PRESETS = new Set([
  "main", "commit", "merge", "mergeeditor", "detached", "empty", "wide", "binary", "huge", "push-error",
  "branch", "search", "codesearch", "discard", "loading", "bigdiff", "lines", "history", "blame", "compare", "palette",
  "bisect", "bisect-done", "rebase", "ctxmenu", "stashview", "terminal", "forge", "forge-detail", "prreview", "ai", "ai-ask", "example", "closed",
]);

export async function prepare(page: Page, opts: OpenOptions = {}) {
  await page.clock.setFixedTime(NOW);
  const storage: Record<string, string> = {};
  // The tour starts by itself on a first run; tests opt in explicitly.
  if (opts.noTour !== false) storage["ratatosk.tour"] = JSON.stringify({ seen: [], dismissed: true });
  for (const [k, v] of Object.entries(opts.storage ?? {})) storage[k] = typeof v === "string" ? v : JSON.stringify(v);
  await page.addInitScript((seed) => {
    (window as unknown as { __RATATOSK_E2E__: boolean }).__RATATOSK_E2E__ = true;
    if (!sessionStorage.getItem("__e2e_seeded")) {
      localStorage.clear();
      for (const [k, v] of Object.entries(seed)) localStorage.setItem(k, v);
      sessionStorage.setItem("__e2e_seeded", "1");
    }
  }, storage);
}

/** Opens the app at `#demo=<preset>` (or the plain connect screen when preset is null). */
export async function open(page: Page, preset: string | null, opts: OpenOptions = {}) {
  await prepare(page, opts);
  const hash = preset ? `#demo=${[preset, ...(opts.flags ?? [])].join("&")}` : opts.flags?.length ? `#${opts.flags.join("&")}` : "";
  await page.goto(`/${hash}`);
  const wait = opts.waitFor ?? (preset && REPO_PRESETS.has(preset) ? "repo" : preset === "picker" ? "picker" : preset ? "none" : "connect");
  if (wait === "repo") await waitRepo(page);
  else if (wait === "connect") await expect(page.getByRole("heading", { name: "서버에 연결" })).toBeVisible();
  else if (wait === "picker") await expect(page.locator(".picker")).toBeVisible();
}

/** Waits until the active tab shows a repo with graph rows. */
export async function waitRepo(page: Page) {
  await expect(page.locator(".tabview:not([hidden]) .graph-pane [role=row]").first()).toBeVisible({ timeout: 15_000 });
}

/** The active tab's root. */
export const view = (page: Page) => page.locator(".tabview:not([hidden])");

/** Graph rows of the active tab. */
export const rows = (page: Page) => view(page).locator(".graph-pane [role=row]");

/** A graph row whose text contains `text`. */
export const row = (page: Page, text: string | RegExp) => rows(page).filter({ hasText: text }).first();

/** The open modal dialog. */
export const dialog = (page: Page) => page.getByRole("dialog").last();

/** The open context menu. */
export const menu = (page: Page) => page.getByRole("menu").last();

/** Clicks a menu item by its visible name. */
export async function pick(page: Page, name: string | RegExp) {
  await menu(page).getByRole("menuitem", { name }).first().click();
}

/** Toast / notice area. */
export const toast = (page: Page) => page.locator(".toast, .notice, [role=status]").filter({ hasNotText: /^$/ });

/** Pretend server controls exposed by the mock bridge. */
export async function mock(page: Page, fn: "fireChange" | "drop" | "setSlow", arg?: unknown) {
  await page.evaluate(([f, a]) => (window as unknown as { __ratatoskMock: Record<string, (x?: unknown) => void> }).__ratatoskMock[f as string](a), [fn, arg] as const);
}

export async function hover(loc: Locator) {
  await loc.scrollIntoViewIfNeeded();
  await loc.hover();
}

export const test = base;
export { expect };
