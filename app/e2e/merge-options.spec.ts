// The Merge dialog's options (--no-ff, --ff-only, --squash) against the mock repo.
import { dialog, expect, menu, open, test, view } from "./fixtures";
import { confirmBtn, ctx, errorDialog, localRow, openPlain } from "./gitops";
import type { Page } from "@playwright/test";

const BRANCH = "feature/search-21";
const option = (page: Page, name: RegExp) => dialog(page).getByRole("radio", { name });
const openMerge = (page: Page) => ctx(page, localRow(page, BRANCH), "현재 브랜치에 Merge");
const topMsg = (page: Page) => view(page).locator(".graph-pane [role=row] .c-msg").nth(1);
const sent = (page: Page) =>
  page.evaluate(() => (window as unknown as { __ratatoskMock: { requests: { type: string; mode?: string }[] } }).__ratatoskMock.requests.filter((r) => r.type === "merge"));
const subject = (page: Page) => view(page).getByRole("textbox", { name: "커밋 메시지" });

test("the plain merge is the default, and the choice is remembered", async ({ page }) => {
  await openPlain(page);
  await openMerge(page);
  await expect(option(page, /^기본/)).toBeChecked();
  await option(page, /^항상 Merge 커밋/).click();
  await confirmBtn(page, "Merge").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await sent(page)).toEqual([{ type: "merge", branch: BRANCH, mode: "noFf" }]);
  await openMerge(page);
  await expect(option(page, /^항상 Merge 커밋/)).toBeChecked();
});

test("arrow keys move the choice and Esc cancels without merging", async ({ page }) => {
  await openPlain(page);
  await openMerge(page);
  await option(page, /^기본/).focus();
  await page.keyboard.press("ArrowDown");
  await expect(option(page, /^항상 Merge 커밋/)).toBeChecked();
  await expect(option(page, /^항상 Merge 커밋/)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(await sent(page)).toEqual([]);
});

test("fast-forward only refuses a diverged branch and offers a merge commit", async ({ page }) => {
  await openPlain(page);
  await openMerge(page);
  await option(page, /^Fast-forward만/).click();
  await confirmBtn(page, "Merge").click();
  const e = errorDialog(page);
  await expect(e).toContainText("Fast-forward할 수 없습니다. Merge 커밋이 필요합니다.");
  await e.getByRole("button", { name: "Merge 커밋 만들기" }).click();
  await expect(topMsg(page)).toHaveText(`Merge branch '${BRANCH}'`);
});

test("squash stages the changes, fills the commit message and commits one commit", async ({ page }) => {
  await openPlain(page);
  const before = await topMsg(page).innerText();
  await openMerge(page);
  await option(page, /^Squash/).click();
  await confirmBtn(page, "Merge").click();
  const banner = view(page).locator(".op-bar");
  await expect(banner).toContainText("Squash Merge");
  await expect(subject(page)).toHaveValue("Squashed commit of the following:");
  await expect(topMsg(page)).toHaveText(before);
  await view(page).getByRole("button", { name: /^커밋( \d+개)?$|에 커밋$/ }).first().click();
  await expect(banner).toHaveCount(0);
  await expect(topMsg(page)).toHaveText("Squashed commit of the following:");
});

test("aborting a squash asks first and empties the message", async ({ page }) => {
  await openPlain(page);
  await openMerge(page);
  await option(page, /^Squash/).click();
  await confirmBtn(page, "Merge").click();
  await expect(subject(page)).toHaveValue("Squashed commit of the following:");
  await view(page).locator(".op-bar").getByRole("button", { name: "중단" }).click();
  await expect(dialog(page)).toContainText("그 뒤에 스테이징한 변경도 함께 버립니다");
  await confirmBtn(page, "중단").click();
  await expect(view(page).locator(".op-bar")).toHaveCount(0);
  await expect(subject(page)).toHaveValue("");
});

test("an older server program offers only the plain merge", async ({ page }) => {
  await open(page, "main", { flags: ["oldserver"] });
  await openMerge(page);
  await expect(dialog(page)).toContainText("서버 프로그램을 업데이트하면");
  await expect(option(page, /^Squash/)).toBeDisabled();
  await confirmBtn(page, "Merge").click();
  await expect(menu(page)).toHaveCount(0);
  expect(await sent(page)).toEqual([{ type: "merge", branch: BRANCH }]);
});
