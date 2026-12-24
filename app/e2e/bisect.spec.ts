// Guided bisect: start from the commit menu, mark to the first bad commit, finish.
import { dialog, expect, menu, open, pick, rows, test, view } from "./fixtures";
import type { Page } from "@playwright/test";

const banner = (page: Page) => view(page).locator(".bisect-bar");

async function startFrom(page: Page, index: number, side: RegExp) {
  await rows(page).nth(index).click({ button: "right" });
  await menu(page).getByRole("menuitem", { name: "Bisect 시작" }).hover();
  await pick(page, side);
}

test("start from the menu, mark good, bad and skip to the answer, then finish", async ({ page }) => {
  await open(page, "main", { flags: ["clean"] });
  await startFrom(page, 0, /여기가 나쁨/);
  await expect(banner(page)).toContainText("좋은 커밋을 하나 고르세요");
  await expect(banner(page).getByRole("button", { name: "지금 커밋이 좋음" })).toBeDisabled();

  await rows(page).nth(20).click({ button: "right" });
  await pick(page, "Bisect: 이 커밋은 좋음");
  await expect(banner(page)).toContainText("남은 단계 약");
  await expect(rows(page).locator(".bchip.good")).toHaveCount(1);
  await expect(rows(page).locator(".bchip.test")).toHaveCount(1);

  const testing = banner(page).locator(".mono");
  const first = await testing.innerText();
  await banner(page).getByRole("button", { name: "건너뛰기" }).click();
  await expect(testing).not.toHaveText(first);
  await expect(rows(page).locator(".bchip.skip")).toHaveCount(1);

  for (let i = 0; i < 15; i++) {
    const at = await testing.innerText();
    await banner(page).getByRole("button", { name: i % 2 ? "좋음" : "나쁨", exact: true }).click();
    await expect(banner(page).locator(".mono")).not.toHaveText(at);
    if (!(await banner(page).getByRole("button", { name: "건너뛰기" }).count())) break;
  }
  await expect(banner(page)).toContainText(/처음 나쁜 커밋:|하나로 좁히지 못했습니다/);
  await banner(page).getByRole("button", { name: "커밋 보기" }).click();
  await expect(view(page).locator(".graph-pane [role=row][aria-selected=true]")).toHaveCount(1);
  // the answer is on screen: finishing asks nothing
  await banner(page).getByRole("button", { name: "끝내기" }).click();
  await expect(banner(page)).toHaveCount(0);
  await expect(rows(page).locator(".bchip")).toHaveCount(0);
});

test("finishing midway asks first, and the palette drives it too", async ({ page }) => {
  await open(page, "bisect");
  await expect(banner(page)).toContainText("남은 단계 약");
  await page.keyboard.press("Control+p");
  await page.getByRole("textbox", { name: "명령 찾기" }).fill("Bisect");
  await page.getByRole("option", { name: "Bisect: 끝내기" }).click();
  await expect(dialog(page)).toContainText("표시한 내용은 지웁니다");
  await dialog(page).getByRole("button", { name: "끝내기" }).click();
  await expect(banner(page)).toHaveCount(0);
});

test("uncommitted changes are refused with a way to stash them", async ({ page }) => {
  await open(page, "main");
  await startFrom(page, 2, /여기가 나쁨/);
  await expect(dialog(page)).toContainText("커밋하지 않은 변경이 있습니다");
  await expect(dialog(page).getByRole("button", { name: "Stash…" })).toBeVisible();
  await expect(banner(page)).toHaveCount(0);
});

test("commits ruled out are dimmed, not hidden", async ({ page }) => {
  await open(page, "bisect");
  const out = view(page).locator(".graph-pane [role=row].bisect-out");
  await expect(out.first()).toBeVisible();
  // the commit under test and the bad one are candidates, the good one is not
  await expect(rows(page).filter({ has: page.locator(".bchip.test") })).not.toHaveClass(/bisect-out/);
  await expect(rows(page).filter({ has: page.locator(".bchip.bad") })).not.toHaveClass(/bisect-out/);
  await expect(rows(page).filter({ has: page.locator(".bchip.good") })).toHaveClass(/bisect-out/);
  await banner(page).getByRole("button", { name: "끝내기" }).click();
  await dialog(page).getByRole("button", { name: "끝내기" }).click();
  await expect(out).toHaveCount(0);
});

test("a checkout with a file in the way names it and can be retried", async ({ page }) => {
  await open(page, "bisect", { flags: ["bisectblock"] });
  const test = banner(page).locator(".mono");
  const before = await test.innerText();
  await banner(page).getByRole("button", { name: "나쁨", exact: true }).click();
  await expect(banner(page)).toContainText("src/graph/layout.cache, notes.txt 때문에");
  await expect(banner(page).getByRole("button", { name: "Stash…" })).toBeVisible();
  await expect(banner(page).getByRole("button", { name: "좋음", exact: true })).toHaveCount(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await banner(page).getByRole("button", { name: "다시 시도" }).click();
  await expect(banner(page)).toContainText("때문에");
  await banner(page).getByRole("button", { name: "다시 시도" }).click();
  await expect(banner(page).getByRole("button", { name: "좋음", exact: true })).toBeVisible();
  await expect(test).not.toHaveText(before);
});

test("a read-only view has no bisect controls", async ({ page }) => {
  await open(page, null, { flags: ["repos"], waitFor: "none" });
  await page.getByRole("region", { name: "내 저장소" }).getByRole("option").filter({ hasText: "dev/dotfiles" }).click();
  await expect(view(page).locator(".view-bar")).toBeVisible();
  await rows(page).nth(1).click({ button: "right" });
  await expect(menu(page)).toBeVisible();
  await expect(menu(page).getByRole("menuitem", { name: /Bisect/ })).toHaveCount(0);
  await expect(banner(page)).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+p");
  await page.keyboard.type("Bisect");
  await expect(page.getByRole("option", { name: /Bisect/ })).toHaveCount(0);
});
