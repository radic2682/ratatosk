// Tab switching, opening a nested repo in a new tab, and the home screen's recent list with pins.
import type { Page } from "@playwright/test";
import { expect as baseExpect, menu, open, pick, test, view, waitRepo } from "./fixtures";

const expect = baseExpect.configure({ timeout: 12_000 });

const tabs = (page: Page) => view(page).locator(".titlebar [role=tab]");
const at = Date.parse("2026-11-14T10:00:00Z");
const recent = (n: number) => Array.from({ length: n }, (_, i) => ({ target: "dev-server", path: `~/projects/repo-${i}`, name: `repo-${i}`, branch: "main", at: at - i * 60_000 }));

/** Layout of the active tab: sidebar width, graph header columns, graph rows drawn. */
const layout = (page: Page) =>
  page.evaluate(() => {
    const v = document.querySelector(".tabview:not([hidden])")!;
    return {
      side: Math.round(v.querySelector(".side")!.getBoundingClientRect().width),
      panel: Math.round(v.querySelector(".panel")!.getBoundingClientRect().width),
      rows: v.querySelectorAll(".graph-pane [role=row]").length,
    };
  });

test.describe("tab switching", () => {
  test("a background tab stays laid out: the first frame after a switch is already final", async ({ page }) => {
    await open(page, "main");
    await expect(tabs(page)).toHaveCount(3);
    await tabs(page).nth(1).click();
    await waitRepo(page);
    const settled = await layout(page);
    await tabs(page).nth(0).click();
    await waitRepo(page);
    // Click and measure in the same task, before any resize observer or effect can run.
    const first = await page.evaluate(() => {
      const t = document.querySelectorAll<HTMLElement>(".tabview:not([hidden]) .titlebar [role=tab]")[1];
      t.click();
      const v = document.querySelector(".tabview:not([hidden])")!;
      return {
        side: Math.round(v.querySelector(".side")!.getBoundingClientRect().width),
        panel: Math.round(v.querySelector(".panel")!.getBoundingClientRect().width),
        rows: v.querySelectorAll(".graph-pane [role=row]").length,
      };
    });
    expect(first).toEqual(settled);
    // Nothing animates on a switch.
    expect(await page.evaluate(() => document.getAnimations().filter((a) => a.playState === "running" && (a as CSSAnimation).animationName !== "spin" && (a as CSSAnimation).animationName !== "pulse").length)).toBe(0);
  });

  test("background tabs are hidden, inert and keep their scroll position", async ({ page }) => {
    await open(page, "main");
    const grows = () => view(page).locator(".grows");
    await grows().evaluate((e) => (e.scrollTop = 900));
    await tabs(page).nth(1).click();
    await waitRepo(page);
    const hidden = page.locator(".tabview[hidden]").first();
    await expect(hidden).toHaveAttribute("inert", "");
    expect(await hidden.evaluate((e) => getComputedStyle(e).visibility)).toBe("hidden");
    await tabs(page).nth(0).click();
    expect(await grows().evaluate((e) => e.scrollTop)).toBe(900);
  });
});

test.describe("nested repo in a new tab", () => {
  const openLib = async (page: Page) => {
    await view(page).locator(".side .sec .row-s", { hasText: "vendor/lib" }).click();
    await pick(page, /저장소로 열기/);
  };

  test("the new tab slides in, shows the repo frame while opening, then the repo", async ({ page }) => {
    await open(page, "extras", { waitFor: "repo" });
    const before = await layout(page);
    await openLib(page);
    await expect(tabs(page)).toHaveCount(2);
    // The chip slides in; the tab is named after the repo while it opens.
    await expect(tabs(page).nth(1)).toHaveClass(/tab-in/);
    await expect(tabs(page).nth(1).locator(".tab-name")).toHaveText("lib");
    const opening = view(page).locator(".repo-opening");
    await expect(opening).toBeVisible();
    await expect(opening.locator(".opening-name")).toHaveText("lib");
    await expect(opening.locator(".opening-path")).toHaveText(/\/vendor\/lib$/);
    await expect(opening.getByRole("status")).toContainText("저장소 여는 중");
    // Same frame as the repo screen: sidebar and right pane where RepoView puts them.
    expect(Math.round((await opening.locator(".side").boundingBox())!.width)).toBe(before.side);
    expect(Math.round((await opening.locator(".panel").boundingBox())!.width)).toBe(before.panel);
    await waitRepo(page);
    await expect(view(page).locator(".repo-opening")).toHaveCount(0);
  });

  test("취소 closes the opening tab and goes back to the repo it came from", async ({ page }) => {
    await open(page, "extras", { waitFor: "repo" });
    // A blank tab in between, so plain "nearest tab" would land there instead of the opener.
    await view(page).locator(".titlebar .tab-plus").click();
    await view(page).locator(".titlebar [role=tab]").first().click();
    await waitRepo(page);
    await openLib(page);
    await expect(tabs(page)).toHaveCount(3);
    await view(page).locator(".repo-opening").getByRole("button", { name: "취소" }).click();
    await expect(tabs(page)).toHaveCount(2);
    await expect(tabs(page).first()).toHaveAttribute("aria-selected", "true");
    await waitRepo(page);
  });

  test("opening the same repo again goes to its tab", async ({ page }) => {
    await open(page, "extras", { waitFor: "repo" });
    await openLib(page);
    await waitRepo(page);
    await tabs(page).first().click();
    await waitRepo(page);
    await openLib(page);
    await expect(tabs(page)).toHaveCount(2);
    await expect(tabs(page).nth(1)).toHaveAttribute("aria-selected", "true");
    await expect(menu(page)).toHaveCount(0);
  });
});

test.describe("home screen: recent repositories", () => {
  test("recent repos sit above the ssh servers, six at first, then 더 보기", async ({ page }) => {
    await open(page, null, { storage: { "ratatosk.recent": recent(9) } });
    const sec = page.locator("section.recents");
    const hostsTop = (await page.locator("[data-tour=hosts]").boundingBox())!.y;
    expect((await sec.boundingBox())!.y).toBeLessThan(hostsTop);
    await expect(sec.locator("h3")).toContainText("최근 저장소9");
    await expect(sec.locator(".recent-row")).toHaveCount(6);
    const more = sec.getByRole("button", { name: "3개 더 보기" });
    await more.click();
    await expect(sec.locator(".recent-row")).toHaveCount(9);
    await sec.getByRole("button", { name: "접기" }).click();
    await expect(sec.locator(".recent-row")).toHaveCount(6);
  });

  test("a pinned repo moves to the top, stays after reload, and never hides behind 더 보기", async ({ page }) => {
    await open(page, null, { storage: { "ratatosk.recent": recent(9) } });
    const rows = page.locator("section.recents .recent-row");
    const last = page.locator("section.recents .recent-row", { hasText: "repo-5" });
    await last.hover();
    await last.getByRole("button", { name: "맨 위에 고정" }).click();
    await expect(rows.first()).toContainText("repo-5");
    await expect(rows.first()).toHaveClass(/pinned/);
    await expect(rows.first().getByRole("button", { name: "고정 풀기" })).toHaveAttribute("aria-pressed", "true");
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("ratatosk.pinnedRepos")!))).toEqual([{ target: "dev-server", path: "~/projects/repo-5" }]);
    await page.reload();
    await expect(rows.first()).toContainText("repo-5");
    await expect(rows.first().locator(".recent-pin")).toBeVisible();
    // Unpin: back in time order.
    await rows.first().hover();
    await rows.first().getByRole("button", { name: "고정 풀기" }).click();
    await expect(rows.first()).toContainText("repo-0");
  });

  test("목록에서 빼기 removes the repo and its pin", async ({ page }) => {
    await open(page, null, { storage: { "ratatosk.recent": recent(2), "ratatosk.pinnedRepos": [{ target: "dev-server", path: "~/projects/repo-1" }] } });
    const rows = page.locator("section.recents .recent-row");
    await expect(rows.first()).toContainText("repo-1");
    await rows.first().hover();
    await rows.first().getByRole("button", { name: "목록에서 빼기" }).click();
    await expect(rows).toHaveCount(1);
    expect(await page.evaluate(() => localStorage.getItem("ratatosk.pinnedRepos"))).toBe("[]");
  });

  test("bad stored entries are ignored and the example repo is never listed", async ({ page }) => {
    await open(page, null, {
      storage: {
        "ratatosk.recent": [{ target: "ratatosk:example", path: "~/projects/ratatosk", name: "ratatosk", at }, { target: "dev-server", path: 5 }, null, ...recent(1)],
        "ratatosk.pinnedRepos": "{not json",
      },
    });
    await expect(page.locator("section.recents .recent-row")).toHaveCount(1);
    // Opening the example repo records nothing.
    const before = await page.evaluate(() => localStorage.getItem("ratatosk.recent"));
    await page.getByRole("button", { name: /예제 저장소로 둘러보기/ }).click();
    await waitRepo(page);
    expect(await page.evaluate(() => localStorage.getItem("ratatosk.recent"))).toBe(before);
  });
});
