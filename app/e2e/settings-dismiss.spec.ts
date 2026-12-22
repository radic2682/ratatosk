// The settings dialog ignores clicks outside it; other dialogs keep closing on them.
import { dialog, expect, open, test } from "./fixtures";

test.describe("settings dialog dismissal", () => {
  test("a click outside leaves it open; Esc and the X button close it", async ({ page }) => {
    await open(page, "main");
    await page.keyboard.press("Control+,");
    await expect(dialog(page)).toContainText("언어");
    await page.locator(".scrim").click({ position: { x: 4, y: 4 } });
    await expect(dialog(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.keyboard.press("Control+,");
    await expect(dialog(page)).toContainText("언어");
    await dialog(page).getByRole("button", { name: "닫기" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("other dialogs still close on an outside click", async ({ page }) => {
    await open(page, "picker");
    await page.locator(".picker").getByRole("button", { name: "Clone", exact: true }).click();
    await expect(dialog(page)).toBeVisible();
    await page.locator(".scrim").click({ position: { x: 4, y: 4 } });
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("in a small window the rows below fade out and can be scrolled to", async ({ page }) => {
    await page.setViewportSize({ width: 960, height: 640 });
    await page.emulateMedia({ colorScheme: "light" });
    await open(page, "main", { storage: { "ratatosk.lang": "en" } });
    await page.keyboard.press("Control+,");
    const body = dialog(page).locator(".set-body");
    await expect(body).toHaveClass(/fade-b/);
    await body.hover();
    await page.mouse.wheel(0, 2000);
    await expect(body).not.toHaveClass(/fade-b/);
    await expect(body.locator(".set-row").last()).toBeInViewport({ ratio: 1 });
  });
});
