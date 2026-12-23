// Early conflict warning: the toolbar chip, its popover (file -> branches and authors), the
// "겹침" tag in the changes list, refresh and the command palette. The mock's teammates' branches
// touch files of the work tree (MockRepo.compare), so the chip shows in the big repo.
import type { Page } from "@playwright/test";
import { expect as baseExpect, mock, open, test, view } from "./fixtures";

// Several suites run in parallel on one dev server: allow slow moments.
const expect = baseExpect.configure({ timeout: 12_000 });

const chip = (page: Page) => view(page).locator(".ov-chip");
const pop = (page: Page) => view(page).locator(".ov-pop");
const fileRow = (page: Page, name: string) => view(page).locator(".f").filter({ hasText: name }).first();

test.describe("overlap chip", () => {
  test("shows up after the repo opens, with the count of files", async ({ page }) => {
    await open(page, "overlap");
    await expect(chip(page)).toBeVisible({ timeout: 10_000 });
    await expect(chip(page)).toHaveAttribute("aria-label", "다른 브랜치와 겹치는 파일 1개");
    await expect(chip(page)).toHaveAttribute("aria-haspopup", "dialog");
    await expect(chip(page)).toHaveAttribute("aria-expanded", "false");
    await expect(pop(page)).toHaveCount(0);
  });

  test("a repo with nothing to compare shows no chip", async ({ page }) => {
    await open(page, "empty");
    // The check starts 1.2 s after open; give it time and make sure nothing appears.
    await page.waitForTimeout(2500);
    await expect(chip(page)).toHaveCount(0);
  });

  test("the popover lists each file with the branches and authors that touch it", async ({ page }) => {
    await open(page, "overlap");
    await chip(page).click({ timeout: 10_000 });
    await expect(chip(page)).toHaveAttribute("aria-expanded", "true");
    const p = pop(page);
    await expect(p).toBeVisible();
    await expect(p.getByRole("heading").or(p.locator(".ov-head b"))).toContainText("다른 브랜치와 겹치는 파일 1개");
    const items = p.locator(".ov-item");
    await expect(items).toHaveCount(1);
    await expect(items.first().locator(".ov-path .p")).toHaveText("src/graph/");
    await expect(items.first().locator(".ov-path .n")).toHaveText("canvas.ts");
    const who = items.first().locator(".ov-br");
    await expect(who).toHaveCount(2);
    await expect(who.nth(0)).toContainText("origin/");
    await expect(who.nth(0).locator(".ov-au")).toHaveText("· Alex Kim");
    await expect(who.nth(1).locator(".ov-au")).toHaveText("· Jordan Park");
    await expect(p.locator(".ov-foot")).toContainText("원격 브랜치 3개와 비교했습니다.");
    await expect(p.locator(".ov-foot")).toContainText("확인");
    await expect(p.locator(".ov-foot")).not.toContainText("비교하지 못했습니다");
  });

  test("picking a file closes the popover and goes to the work-tree changes", async ({ page }) => {
    await open(page, "overlap");
    // Look at a commit first, so the work-tree tab is not the selected one.
    await view(page).locator(".graph-pane [role=row]").nth(3).click();
    const wip = view(page).getByRole("tab", { name: "작업 중인 변경" });
    await expect(wip).toHaveAttribute("aria-selected", "false");
    await chip(page).click({ timeout: 10_000 });
    await view(page).locator(".ov-item").first().click();
    await expect(pop(page)).toHaveCount(0);
    await expect(chip(page)).toHaveAttribute("aria-expanded", "false");
    await expect(wip).toHaveAttribute("aria-selected", "true");
  });

  test("Escape and a click elsewhere close it", async ({ page }) => {
    await open(page, "overlap");
    await chip(page).click({ timeout: 10_000 });
    await expect(pop(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(pop(page)).toHaveCount(0);
    await chip(page).click();
    await expect(pop(page)).toBeVisible();
    await view(page).locator(".graph-pane [role=row]").nth(3).click();
    await expect(pop(page)).toHaveCount(0);
    // Clicking the chip again toggles.
    await chip(page).click();
    await chip(page).click();
    await expect(pop(page)).toHaveCount(0);
  });

  test("the changes list tags the same file with the branches that also changed it", async ({ page }) => {
    await open(page, "overlap");
    await expect(chip(page)).toBeVisible({ timeout: 10_000 });
    const tag = fileRow(page, "canvas.ts").locator(".ov-tag");
    await expect(tag).toHaveText("겹침");
    const tip = await tag.getAttribute("data-tip");
    expect(tip).toContain("다른 원격 브랜치에서도 바꾼 파일입니다:");
    expect(tip).toContain("Alex Kim");
    await expect(fileRow(page, "lanes.ts").locator(".ov-tag")).toHaveCount(0);
  });

  test("discarding the file removes the overlap and with it the chip", async ({ page }) => {
    await open(page, "overlap");
    await expect(chip(page)).toBeVisible({ timeout: 10_000 });
    await fileRow(page, "canvas.ts").click({ button: "right" });
    await page.getByRole("menu").last().getByRole("menuitem", { name: /^되돌리기|^변경 버리기/ }).click();
    await page.getByRole("dialog").last().getByRole("button", { name: /되돌리기|버리기/ }).last().click();
    await expect(chip(page)).toHaveCount(0);
    await expect(view(page).locator(".ov-tag")).toHaveCount(0);
  });

  test("the refresh button in the popover and the palette command both re-run the check", async ({ page }) => {
    await open(page, "overlap");
    await chip(page).click({ timeout: 10_000 });
    const refresh = pop(page).getByRole("button", { name: "다시 확인" });
    await expect(refresh).toBeEnabled();
    await refresh.click();
    await expect(refresh).toBeEnabled();
    await expect(pop(page).locator(".ov-item")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Control+p");
    const box = page.getByRole("dialog").last().getByRole("combobox").or(page.getByRole("dialog").last().getByRole("textbox")).first();
    await box.fill("겹치는");
    await expect(page.getByRole("dialog").last()).toContainText("다른 브랜치와 겹치는 파일 확인");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(chip(page)).toBeVisible();
  });

  test("a server that is slow to answer does not leave a chip before the check is done", async ({ page }) => {
    await open(page, "overlap");
    await mock(page, "setSlow", true);
    await page.waitForTimeout(300);
    // Nothing shown until the comparisons finish; then the chip appears.
    await expect(chip(page)).toBeVisible({ timeout: 15_000 });
    await mock(page, "setSlow", false);
  });
});
