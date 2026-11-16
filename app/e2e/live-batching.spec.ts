// Bursts of watcher events cost one Status / one Refs / one graph rebuild (core/coalesce.ts,
// useRepo.ts), and profiling entries land in window.__ratatoskPerf (core/perf.ts).
import type { Page } from "@playwright/test";
import { expect, open, rows, test } from "./fixtures";

type MockWin = { __ratatoskMock: { requests: { type: string; offset?: number }[]; fireChange(): void; addCommits(n: number): void } };
const count = (page: Page, type: string) => page.evaluate((t) => (window as unknown as MockWin).__ratatoskMock.requests.filter((r) => r.type === t).length, type);
const settle = (page: Page) => page.waitForTimeout(600);

test("five work-tree events in a row ask for Status once", async ({ page }) => {
  // `lines` opens a single tab, so every mock event goes to the visible repo.
  await open(page, "lines");
  await settle(page);
  const before = await count(page, "status");
  await page.evaluate(() => {
    const m = (window as unknown as MockWin).__ratatoskMock;
    for (let i = 0; i < 5; i++) m.fireChange();
  });
  await settle(page);
  expect((await count(page, "status")) - before).toBe(1);
});

test("a burst of new commits rebuilds the graph once and reads Refs once", async ({ page }) => {
  await open(page, "lines");
  await settle(page);
  const refs0 = await count(page, "refs");
  const page0 = await page.evaluate(() => (window as unknown as MockWin).__ratatoskMock.requests.filter((r) => r.type === "log" && r.offset === 0).length);
  const firstMsg = await rows(page).nth(1).locator(".c-msg").textContent();
  await page.evaluate(() => {
    const m = (window as unknown as MockWin).__ratatoskMock;
    for (let i = 0; i < 4; i++) m.addCommits(1);
  });
  await settle(page);
  expect((await count(page, "refs")) - refs0).toBe(1);
  const page0After = await page.evaluate(() => (window as unknown as MockWin).__ratatoskMock.requests.filter((r) => r.type === "log" && r.offset === 0).length);
  expect(page0After - page0).toBe(1);
  // And the new commits are on screen.
  await expect(rows(page).nth(1).locator(".c-msg")).not.toHaveText(firstMsg ?? "");
});

test("profiling hooks record page loads and lane draws", async ({ page }) => {
  await open(page, "lines");
  const perf = await page.evaluate(() => (window as unknown as { __ratatoskPerf?: { name: string; ms: number }[] }).__ratatoskPerf ?? []);
  expect(perf.some((e) => e.name === "page" && e.ms >= 0)).toBe(true);
  expect(perf.some((e) => e.name === "draw")).toBe(true);
  const measures = await page.evaluate(() => performance.getEntriesByType("measure").filter((m) => m.name.startsWith("ratatosk:")).length);
  expect(measures).toBeGreaterThan(0);
});
