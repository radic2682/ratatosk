// Connect screen: the address box filters a long ssh host list, and the list folds after six hosts.
// `&manyhosts` adds 15 made-up hosts to the mock's 5 (20 in all).
import type { Page } from "@playwright/test";
import { expect, open, test } from "./fixtures";

const hostRows = (page: Page) => page.locator(".host-row");
const address = (page: Page) => page.getByRole("textbox", { name: "ssh 주소" });
const toggle = (page: Page) => page.locator("section[data-tour=hosts] .recent-more");

test.describe("connect screen: long host list", () => {
  test("shows six hosts and a 모두 보기 row, which expands, folds and is remembered", async ({ page }) => {
    await open(page, null, { flags: ["manyhosts"] });
    await expect(hostRows(page)).toHaveCount(6);
    await expect(toggle(page)).toHaveText("모두 보기 (20)");
    await toggle(page).click();
    await expect(hostRows(page)).toHaveCount(20);
    await expect(toggle(page)).toHaveText("접기");
    await expect(toggle(page)).toHaveAttribute("aria-expanded", "true");
    await page.reload();
    await expect(hostRows(page)).toHaveCount(20);
    await toggle(page).click();
    await expect(hostRows(page)).toHaveCount(6);
  });

  test("few hosts show no toggle row", async ({ page }) => {
    await open(page, null);
    await expect(hostRows(page)).toHaveCount(5);
    await expect(toggle(page)).toHaveCount(0);
  });

  test("typing filters by alias, host name and user, ignoring case, over the whole list", async ({ page }) => {
    await open(page, null, { flags: ["manyhosts"] });
    await address(page).fill("WEB-0");
    await expect(hostRows(page)).toHaveCount(5);
    await expect(toggle(page)).toHaveCount(0);
    await address(page).fill("cache-02.example");
    await expect(hostRows(page)).toHaveCount(1);
    await expect(hostRows(page).first()).toContainText("cache-02");
    await address(page).fill("dba");
    await expect(hostRows(page)).toHaveCount(4);
    await address(page).fill("");
    await expect(hostRows(page)).toHaveCount(6);
  });

  test("no match says so, and Enter still connects to what was typed", async ({ page }) => {
    await open(page, null, { flags: ["manyhosts"] });
    await address(page).fill("zzz-nothing");
    await expect(hostRows(page)).toHaveCount(0);
    await expect(page.getByText("일치하는 서버가 없습니다")).toBeVisible();
    await address(page).press("Enter");
    await expect(page.getByRole("status")).toContainText("zzz-nothing");
  });

  test("Up/Down walk the filtered rows and Enter connects the highlighted one", async ({ page }) => {
    await open(page, null, { flags: ["manyhosts"] });
    await address(page).fill("db-0");
    await expect(hostRows(page)).toHaveCount(4);
    await address(page).press("ArrowDown");
    await address(page).press("ArrowDown");
    await expect(hostRows(page).nth(1).locator(".host")).toHaveClass(/act/);
    await address(page).press("Enter");
    await expect(page.getByRole("status")).toContainText("db-02");
  });
});
