// Helpers shared by the branch / history / stash / dnd specs (selectors for the repo view).
import type { Locator, Page } from "@playwright/test";
import { dialog, expect, menu, open, pick, view } from "./fixtures";

/** A plain repo (ratatosk, 5000 commits, feature/graph-canvas checked out, 7 changed files). */
export const openPlain = async (page: Page, flags: string[] = []) => {
  await open(page, "plain", { waitFor: "repo", flags });
  // The work-in-progress row comes with the status and moves the commits down by one.
  await expect(view(page).locator(".grow.wip")).toBeVisible();
};

const exact = (s: string) => new RegExp(`^${s.replace(/[.*+?^${}()|[\]\/]/g, "\$&")}$`);

export const side = (page: Page) => view(page).locator(".side");
/** Local branch row in the sidebar. */
export const localRow = (page: Page, name: string) => side(page).locator(".row-s[aria-selected]:not(.sub)").filter({ has: page.locator(".row-t", { hasText: exact(name) }) });
/** Remote-tracking branch row (name without the remote prefix) in the sidebar. */
export const remoteRow = (page: Page, short: string) => side(page).locator(".row-s.sub").filter({ has: page.locator(".row-t", { hasText: exact(short) }) });
export const tagRow = (page: Page, name: string) => side(page).locator(".row-s.dim[role=treeitem]").filter({ has: page.locator(".row-t", { hasText: exact(name) }) });
export const stashRows = (page: Page) => side(page).locator(".row-s.stash");
/** Names of the local branches listed in the sidebar. */
export const localNames = (page: Page) => side(page).locator(".row-s[aria-selected]:not(.sub) .row-t").allTextContents();

/** The checked-out branch, as the toolbar's branch button shows it. */
export const currentBranch = (page: Page) => view(page).locator(".toolbar .pick-t");
/** A branch chip in the graph (local, head or remote). */
export const chip = (page: Page, name: string) => view(page).locator(".graph-pane .ref[data-ref]").filter({ has: page.locator(".ref-t", { hasText: exact(name) }) }).first();
/** Graph row (display order, 0 = work-in-progress row) carrying the chip `name`. */
export const rowWithChip = (page: Page, name: string) => view(page).locator(".graph-pane [role=row]").filter({ has: page.locator(".ref-t", { hasText: exact(name) }) }).first();

export const tb = (page: Page, name: string | RegExp) => view(page).locator(".toolbar").getByRole("button", { name });
/** The sidebar's 새 브랜치 button (the toolbar has none). */
export const newBranchBtn = (page: Page) => side(page).getByRole("button", { name: "새 브랜치" });
/** Opens the toolbar's Stash menu and returns one of its two entries. */
export async function stashItem(page: Page, name: "Stash" | "Pop") {
  await tb(page, "Stash").click();
  return menu(page).getByRole("menuitem", { name, exact: true });
}
/** Toolbar Stash menu, then the entry. */
export const toolbarStash = async (page: Page, name: "Stash" | "Pop" = "Stash") => (await stashItem(page, name)).click();
export const confirmBtn = (page: Page, name: string | RegExp) => dialog(page).getByRole("button", { name, exact: typeof name === "string" });

/** Context menu on a locator, then a click on an item. */
export async function ctx(page: Page, target: Locator, item: string | RegExp) {
  await target.scrollIntoViewIfNeeded();
  await target.click({ button: "right" });
  await pick(page, item);
}


/** Error dialog (the app's ErrorDialog). */
export const errorDialog = (page: Page) => page.getByRole("dialog").filter({ hasText: /못했습니다/ }).last();

/** Summaries (message column) of the graph rows from `from` on. */
export async function summaries(page: Page, from = 0, n = 8): Promise<string[]> {
  const rs = view(page).locator(".graph-pane [role=row] .c-msg");
  await expect(rs.nth(from)).toBeVisible();
  const all = await rs.allTextContents();
  return all.slice(from, from + n).map((s) => s.trim());
}

export { menu };
