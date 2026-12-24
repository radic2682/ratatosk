// The Reflog view: where HEAD has been, lost commits, and getting them back.
// `#demo=reflog` opens it on the mock, whose reflog holds commits no branch has any more.
import type { Page } from "@playwright/test";
import { dialog, expect, menu, open, pick, row, test, view, waitRepo } from "./fixtures";

const LOST = "WIP: batch lane layout by page";

const reflog = (page: Page) => view(page).getByRole("region", { name: "Reflog", exact: true });
const entries = (page: Page) => reflog(page).getByRole("option");
const entry = (page: Page, text: string) => entries(page).filter({ hasText: text }).first();
const bar = (page: Page) => reflog(page).getByRole("toolbar");
async function openFromPalette(page: Page) {
  await page.keyboard.press("Control+p");
  await page.getByPlaceholder("명령 찾기").fill("reflog");
  await page.keyboard.press("Enter");
}
const title = (page: Page) => view(page).locator(".ci-title");

test("lists where HEAD has been and marks commits that are no longer in the graph", async ({ page }) => {
  await open(page, "reflog", { waitFor: "repo" });
  await expect(entries(page).first()).toHaveAttribute("aria-selected", "true");
  await expect(entries(page).nth(1)).toContainText("moving to HEAD~2");
  await expect(entry(page, LOST)).toContainText("그래프에 없음");
  await expect(entries(page).first()).not.toContainText("그래프에 없음");
});

test("picking an entry shows its commit; arrows move and Esc closes", async ({ page }) => {
  await open(page, "reflog", { waitFor: "repo" });
  await entry(page, LOST).click();
  await expect(title(page)).toHaveText(LOST);
  await expect(reflog(page)).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(title(page)).toHaveText("Try a ring buffer for lane colors");
  await page.keyboard.press("ArrowUp");
  await expect(title(page)).toHaveText(LOST);
  await page.keyboard.press("Escape");
  await expect(reflog(page)).toHaveCount(0);
  // the lost commit's detail stays on the right
  await expect(title(page)).toHaveText(LOST);
});

test("Enter on a commit in the graph goes there and closes the view", async ({ page }) => {
  await open(page, "reflog", { waitFor: "repo" });
  await entries(page).nth(1).click();
  await page.keyboard.press("Enter");
  await expect(reflog(page)).toHaveCount(0);
  await expect(view(page).locator(".graph-pane [role=row][aria-selected=true]")).toHaveCount(1);
});

test("a lost commit gets a branch and comes back into the graph", async ({ page }) => {
  await open(page, "reflog", { waitFor: "repo" });
  await entry(page, LOST).click();
  await bar(page).getByRole("button", { name: "여기서 브랜치 만들기" }).click();
  await dialog(page).getByRole("textbox").first().fill("rescue");
  await page.keyboard.press("Enter");
  await expect(entry(page, LOST)).not.toContainText("그래프에 없음");
  await page.keyboard.press("Escape");
  await expect(row(page, LOST)).toBeVisible();
});

test("Reset from the bar and the context menu asks first", async ({ page }) => {
  await open(page, "reflog", { waitFor: "repo" });
  await entry(page, LOST).click();
  await bar(page).getByRole("button", { name: "Reset" }).click();
  await expect(menu(page).getByRole("menuitem", { name: /Soft|Mixed|Hard/ })).toHaveCount(3);
  await pick(page, /Hard/);
  await expect(dialog(page)).toContainText("Hard Reset");
  await dialog(page).getByRole("button", { name: "Reset", exact: true }).click();
  // the reset is the newest entry now, and the commit is back in the graph
  await expect(entries(page).first()).toContainText("reset");
  await expect(entry(page, LOST)).not.toContainText("그래프에 없음");

  await entry(page, "Fix scrol jump after fetch").click({ button: "right" });
  await expect(menu(page).getByRole("menuitem", { name: /여기로 Reset/ })).toBeVisible();
  await expect(menu(page).getByRole("menuitem", { name: "Cherry-pick" })).toBeVisible();
  await expect(menu(page).getByRole("menuitem", { name: "SHA 복사" })).toBeVisible();
});

test("opens from a branch's menu and the command palette", async ({ page }) => {
  await open(page, "main");
  await view(page).locator(".side [role=treeitem]").filter({ hasText: "main" }).first().click({ button: "right" });
  await pick(page, "이 브랜치의 Reflog");
  await expect(reflog(page).locator(".sv-sub")).toHaveText("main");
  await expect(entries(page).first()).toBeVisible();
  await page.keyboard.press("Escape");
  await openFromPalette(page);
  await expect(reflog(page).locator(".sv-sub")).toHaveText("HEAD");
});

test("a read-only view does not offer the reflog", async ({ page }) => {
  // its bare copy has no reflog to show
  await open(page, null, { flags: ["repos"] });
  await page.getByRole("region", { name: "내 저장소" }).getByRole("option").filter({ hasText: "dev/dotfiles" }).click();
  await waitRepo(page);
  const none = () => expect(menu(page).getByRole("menuitem", { name: /Reflog/ })).toHaveCount(0);
  await view(page).getByRole("button", { name: "저장소 메뉴" }).click();
  await expect(menu(page)).toBeVisible();
  await none();
  await page.keyboard.press("Escape");
  await view(page).locator(".side [role=treeitem]").filter({ hasText: "main" }).first().click({ button: "right" });
  await expect(menu(page)).toBeVisible();
  await none();
  await page.keyboard.press("Escape");
  await view(page).locator(".graph-pane [role=row]").first().click({ button: "right" });
  await expect(menu(page)).toBeVisible();
  await none();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+p");
  await page.getByPlaceholder("명령 찾기").fill("reflog");
  await expect(page.getByRole("option", { name: /Reflog/ })).toHaveCount(0);
});

test("the detached-HEAD row in the sidebar has the HEAD actions", async ({ page }) => {
  await open(page, "detached");
  const headRow = view(page).locator(".side [role=treeitem]").filter({ hasText: "분리된 HEAD" });
  await headRow.click({ button: "right" });
  for (const name of ["여기서 브랜치 만들기…", "여기에 태그 붙이기…", "Reflog 보기 (잃어버린 커밋 찾기)", "SHA 복사"]) await expect(menu(page).getByRole("menuitem", { name })).toBeVisible();
  await pick(page, "Reflog 보기 (잃어버린 커밋 찾기)");
  await expect(reflog(page).locator(".sv-sub")).toHaveText("HEAD");
  await page.keyboard.press("Escape");
  await headRow.focus();
  await page.keyboard.press("Shift+F10");
  await pick(page, "여기서 브랜치 만들기…");
  await dialog(page).getByRole("textbox").first().fill("from-head");
  await page.keyboard.press("Enter");
  await expect(view(page).locator(".side [role=treeitem]").and(page.getByRole("treeitem", { name: "from-head", exact: true }))).toBeVisible();
});
