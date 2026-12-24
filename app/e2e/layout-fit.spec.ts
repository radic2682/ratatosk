// What stays visible when the window is small, and what the views look like when they open or the
// connection is gone.
import type { Page } from "@playwright/test";
import { dialog, expect, menu, open, test, view } from "./fixtures";
import { currentBranch, openPlain } from "./gitops";

const pane = (page: Page) => view(page).locator(".diff-pane");
const WIDTHS = [1600, 1440, 1360, 1300, 1250, 1200, 1100, 1000, 960];

test("the diff header keeps its close button whole and the file name readable at every width", async ({ page }) => {
  await openPlain(page);
  await view(page).getByRole("option").filter({ hasText: "svg-renderer.ts" }).click();
  await expect(pane(page)).toBeVisible();
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 640 });
    await expect
      .poll(() =>
        pane(page).evaluate((el) => {
          const box = el.getBoundingClientRect();
          const x = el.querySelector(".dov-close")!.getBoundingClientRect();
          const name = el.querySelector(".dov-name")!;
          return { close: x.right <= box.right && x.width >= 24, name: name.scrollWidth <= name.clientWidth };
        }),
      )
      .toEqual({ close: true, name: true });
  }
});

test("a narrow diff header keeps the view options in its menu", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 640 });
  await openPlain(page);
  await view(page).getByRole("option").filter({ hasText: "svg-renderer.ts" }).click();
  await expect(pane(page).getByRole("radiogroup")).toHaveCount(0);
  await pane(page).getByRole("button", { name: "더 보기" }).click();
  await expect(menu(page).getByRole("menuitemcheckbox", { name: "나란히" })).toHaveAttribute("aria-checked", "true");
  await menu(page).getByRole("menuitemcheckbox", { name: "한 줄로" }).click();
  await expect(pane(page).locator(".diff-body.inline")).toBeVisible();
  // Esc in the menu closes the menu only.
  await pane(page).getByRole("button", { name: "더 보기" }).click();
  await expect(menu(page).getByRole("menuitemcheckbox", { name: "줄 바꿈" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);
  await expect(pane(page)).toBeVisible();
});

test("the toolbar and the status bar fit at every width, and the branch name keeps its end", async ({ page }) => {
  await openPlain(page);
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 640 });
    await expect
      .poll(() =>
        view(page).evaluate((el) => {
          const fits = (s: string) => el.querySelector(s)!.scrollWidth <= el.querySelector(s)!.clientWidth;
          const end = el.querySelector(".pick-e") as HTMLElement;
          // Whole, or not shown at all (icon only).
          return [fits(".toolbar"), fits(".statusbar"), end.scrollWidth <= end.clientWidth || !end.offsetWidth];
        }),
      )
      .toEqual([true, true, true]);
  }
  await expect(currentBranch(page)).toHaveText("feature/graph-canvas");
  // Icon only: the name is still its accessible name and tooltip.
  const picker = view(page).locator(".pick");
  await expect(picker).toHaveAccessibleName("feature/graph-canvas");
  await expect(picker).toHaveAttribute("data-tip", "feature/graph-canvas");
});

test("the search field in use is at least 240px wide without pushing the toolbar over", async ({ page }) => {
  await openPlain(page);
  for (const width of [1440, 1200, 960]) {
    await page.setViewportSize({ width, height: 640 });
    await page.keyboard.press("Control+k");
    const input = view(page).getByRole("textbox", { name: "커밋 검색" });
    await expect(input).toBeFocused();
    await expect.poll(async () => (await view(page).locator(".toolbar .search").boundingBox())!.width).toBeGreaterThanOrEqual(240);
    await expect(input).toBeFocused();
    expect(await view(page).locator(".toolbar").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.keyboard.press("Escape");
    // The narrowest toolbar folds the field back into its button.
    await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).not.toBe("INPUT");
  }
});

for (const [demo, name, focus] of [
  ["history", "파일 기록", ".hist[aria-selected=true]"],
  ["blame", "줄별 작성자", ".blame"],
  ["compare", "비교", ".f[aria-selected=true]"],
] as const) {
  test(`${name} opens with focus in its content and no tooltip, and Esc closes it`, async ({ page }) => {
    await open(page, demo);
    const sv = page.getByRole("region", { name, exact: true });
    await expect(sv.locator(focus)).toBeFocused();
    await page.waitForTimeout(400);
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(sv).toHaveCount(0);
  });
}

test("Tab still shows the tooltip of the button it reaches", async ({ page }) => {
  await open(page, "blame");
  await expect(page.locator(".blame")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(page.locator(".sv-close")).toBeFocused();
  await expect(page.getByRole("tooltip")).toContainText("닫기");
});

test("a rejected push suggests Pull and keeps force push out of the way", async ({ page }) => {
  await open(page, "push-error");
  const d = dialog(page);
  await expect(d.getByRole("button", { name: "Pull", exact: true })).toBeFocused();
  await expect(d.getByRole("button", { name: "Pull", exact: true })).toHaveClass(/primary/);
  await expect(d.getByRole("button", { name: "닫기", exact: true }).last()).not.toHaveClass(/primary/);
  const x = async (n: string) => (await d.getByRole("button", { name: n, exact: true }).last().boundingBox())!.x;
  expect(await x("강제 Push…")).toBeLessThan(await x("닫기"));
  expect(await x("닫기")).toBeLessThan(await x("Pull"));
});

test("nothing claims to be live while the connection is lost", async ({ page }) => {
  await open(page, "closed");
  const v = view(page);
  await expect(v.locator(".grow.wip")).toContainText("끊김");
  await expect(v.locator(".grow.wip")).not.toContainText("실시간");
  await expect(v.locator(".ptabs .live-dot")).toHaveClass(/off/);
  await expect(v.locator(".statusbar .ok")).toHaveCount(0);
});

test("one author has one avatar colour in the graph and in the file history", async ({ page }) => {
  await open(page, "history");
  const colours = await page.evaluate(() => {
    const by = new Map<string, Set<string>>();
    for (const el of document.querySelectorAll<HTMLElement>(".av")) {
      const k = el.textContent ?? "";
      by.set(k, (by.get(k) ?? new Set()).add(el.style.background));
    }
    return [...by.values()].map((s) => s.size);
  });
  expect(colours.length).toBeGreaterThan(2);
  expect(new Set(colours)).toEqual(new Set([1]));
});
