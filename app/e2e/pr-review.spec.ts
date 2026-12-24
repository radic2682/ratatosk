// Reviewing a pull request against the mock forge: conversation, changed files with line comments,
// pending comments and the review bar. `#demo=prreview` opens #42's changed files.
import type { Page } from "@playwright/test";
import { expect as baseExpect, menu, open, pick, test, view } from "./fixtures";

const expect = baseExpect.configure({ timeout: 12_000 });

const prv = (page: Page) => view(page).locator(".prv");
const line = (page: Page, text: string) => prv(page).locator(".diff .dl").filter({ hasText: text });
const tab = (page: Page, name: RegExp) => prv(page).getByRole("tab", { name });
const openMenu = async (page: Page) => {
  await prv(page).getByRole("button", { name: /^리뷰 제출/ }).click();
  return page.getByRole("dialog", { name: "리뷰 제출" });
};

test.describe("PR review", () => {
  test("files show the inline threads under their lines; a reply joins the thread", async ({ page }) => {
    await open(page, "prreview");
    await expect(tab(page, /^바뀐 파일/)).toHaveAttribute("aria-selected", "true");
    await expect(prv(page).locator(".prr-files .f")).toHaveCount(6);
    const thread = prv(page).locator(".prr-note .prr-thread").filter({ hasText: "Why not keep" });
    await expect(thread.locator(".prr-c")).toHaveCount(2);
    await expect(prv(page).locator(".prr-note .prr-thread").filter({ hasText: "old fallback" })).toContainText("해결됨");
    await thread.getByRole("button", { name: "답글" }).click();
    const box = thread.getByRole("textbox", { name: "답글" });
    await box.fill("Sorted it.");
    await box.press("Control+Enter");
    await expect(thread.locator(".prr-c")).toHaveCount(3);
    await expect(thread).toContainText("Sorted it.");
  });

  test("Esc closes the composer, not the view", async ({ page }) => {
    await open(page, "prreview");
    const l = line(page, "const pad = 8;");
    await l.hover();
    await l.getByRole("button", { name: "이 줄에 댓글" }).click();
    const box = prv(page).getByRole("textbox", { name: "이 줄에 댓글" });
    await expect(box).toBeFocused();
    await box.press("Escape");
    await expect(box).toHaveCount(0);
    await expect(prv(page)).toBeVisible();
  });

  test("a line comment waits for the review, then is posted with it", async ({ page }) => {
    await open(page, "prreview");
    await line(page, "const pad = 8;").click({ button: "right" });
    await expect(menu(page)).toBeVisible();
    await pick(page, "이 줄에 댓글");
    await prv(page).getByRole("textbox", { name: "이 줄에 댓글" }).fill("Name this constant.");
    await prv(page).getByRole("button", { name: "리뷰에 추가" }).click();
    const pending = prv(page).locator(".prr-thread.pending");
    await expect(pending).toContainText("대기 중");
    await expect(pending).toContainText("Name this constant.");

    // Kept while the view is closed and opened again.
    await prv(page).getByRole("button", { name: "닫기" }).click();
    await view(page).locator(".side .pr-row").filter({ hasText: "#42" }).click();
    await tab(page, /^바뀐 파일/).click();
    await expect(pending).toContainText("Name this constant.");

    const pop = await openMenu(page);
    await expect(pop).toContainText("대기 중인 줄 댓글 1개");
    await pop.getByRole("radio", { name: /^변경 요청하기/ }).check();
    await expect(pop.getByRole("button", { name: "제출" })).toBeDisabled();
    await pop.getByRole("textbox", { name: "요약" }).fill("One naming fix.");
    await pop.getByRole("textbox", { name: "요약" }).press("Control+Enter");
    await expect(pop).toHaveCount(0);
    await expect(prv(page).locator(".prr-thread.pending")).toHaveCount(0);
    await expect(prv(page).locator(".prr-note .prr-thread").filter({ hasText: "Name this constant." })).toBeVisible();
    await tab(page, /^대화/).click();
    await expect(prv(page).locator(".prr-conv")).toContainText("One naming fix.");
  });

  test("conversation: verdicts, a jump to the line and a general comment", async ({ page }) => {
    await open(page, "forge-detail");
    const conv = prv(page).locator(".prr-conv");
    await expect(conv.locator(".prr-thread")).toHaveCount(4);
    await expect(conv).toContainText("승인됨");
    const box = conv.getByRole("textbox");
    await box.fill("Thanks **all**");
    await box.press("Control+Enter");
    await expect(conv.locator(".prr-thread")).toHaveCount(5);
    await expect(conv.locator("strong").last()).toHaveText("all");
    await expect(box).toHaveValue("");
    await conv.getByRole("button", { name: "app/src/core/lanes.ts 16번째 줄" }).click();
    await expect(tab(page, /^바뀐 파일/)).toHaveAttribute("aria-selected", "true");
    await expect(prv(page).locator(".prr-note").filter({ hasText: "Why not keep" })).toBeVisible();
  });

  test("approving updates the review state; a refusal shows the forge's message", async ({ page }) => {
    await open(page, "forge");
    await view(page).locator(".side .pr-row").filter({ hasText: "#41" }).click();
    let pop = await openMenu(page);
    await pop.getByRole("radio", { name: /^승인하기/ }).check();
    await pop.getByRole("button", { name: "제출" }).click();
    await expect(pop).toHaveCount(0);
    await expect(prv(page).locator(".prv-v.ok")).toContainText("승인됨");

    await open(page, "forge", { flags: ["reviewerr"] });
    await view(page).locator(".side .pr-row").filter({ hasText: "#42" }).click();
    pop = await openMenu(page);
    await pop.getByRole("radio", { name: /^승인하기/ }).check();
    await pop.getByRole("button", { name: "제출" }).click();
    await expect(pop.getByRole("alert")).toContainText("서버가 요청을 거절했습니다");
    await pop.getByRole("button", { name: "자세히" }).click();
    await expect(pop).toContainText("Can not approve your own pull request");
    await page.keyboard.press("Escape");
    await expect(pop).toHaveCount(0);
    await expect(prv(page)).toBeVisible();
  });
});
