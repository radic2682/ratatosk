// Auto fetch (settings → 자동 Fetch): also fetches when you come back to the window, at most once a
// minute, and says so when it fails instead of failing silently every interval.
import type { Page } from "@playwright/test";
import { expect, open, test, toast } from "./fixtures";

type MockWin = { __ratatoskMock: { requests: { type: string }[] } };
const fetches = (page: Page) => page.evaluate(() => (window as unknown as MockWin).__ratatoskMock.requests.filter((r) => r.type === "fetch").length);
const comeBack = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("focus")));

test("coming back to the window fetches once; again within a minute does nothing", async ({ page }) => {
  await open(page, "lines", { storage: { "ratatosk.autoFetchMin": 1 } });
  const before = await fetches(page);
  await comeBack(page);
  await expect.poll(() => fetches(page)).toBe(before + 1);
  // The test clock is fixed, so "within a minute" holds for the second focus.
  await comeBack(page);
  await page.waitForTimeout(400);
  expect(await fetches(page)).toBe(before + 1);
});

test("on by default: coming back fetches without any setting", async ({ page }) => {
  await open(page, "lines");
  const before = await fetches(page);
  await comeBack(page);
  await expect.poll(() => fetches(page)).toBe(before + 1);
});

test("with auto fetch turned off, coming back does not fetch", async ({ page }) => {
  await open(page, "lines", { storage: { "ratatosk.autoFetchMin": 0 } });
  const before = await fetches(page);
  await comeBack(page);
  await page.waitForTimeout(400);
  expect(await fetches(page)).toBe(before);
});

test("a failing auto fetch says so once, with git's reason", async ({ page }) => {
  await open(page, "lines", { flags: ["fetch-error"], storage: { "ratatosk.autoFetchMin": 1 } });
  await comeBack(page);
  await expect(toast(page).filter({ hasText: "자동 Fetch하지 못했습니다" })).toContainText("Permission denied (publickey)");
});

test("the settings offer every minute, and remember it", async ({ page }) => {
  await open(page, null);
  await page.keyboard.press("Control+,");
  await page.getByRole("dialog").getByRole("button", { name: /^자동 Fetch/ }).click();
  await page.getByRole("menu").last().getByRole("menuitemcheckbox", { name: "1분마다" }).click();
  expect(await page.evaluate(() => localStorage.getItem("ratatosk.autoFetchMin"))).toBe("1");
});
