import { expect, open, test, view } from "./fixtures";

type Ctl = { __ratatoskMock: { stall(on: boolean): void } };

test("a server that stops answering shows a quiet notice and recovers", async ({ page }) => {
  // Short timings so the test does not wait the real 12 s.
  await page.addInitScript(() => {
    Object.assign(window, { __RATATOSK_PING_MS__: 300, __RATATOSK_STALL_MS__: 1000 });
  });
  await open(page, "main");
  const notice = view(page).getByText("서버가 응답하지 않습니다");
  const hostDot = view(page).locator(".side-host");
  await expect(notice).toHaveCount(0);
  await expect(hostDot).not.toHaveAttribute("data-tip", /응답하지 않습니다/);

  await page.evaluate(() => (window as unknown as Ctl).__ratatoskMock.stall(true));
  await expect(notice).toBeVisible({ timeout: 5000 });
  await expect(hostDot).toHaveAttribute("data-tip", /서버가 응답하지 않습니다/);
  await expect(page.locator('.tab.on').first()).toHaveAttribute("data-tip", /서버가 응답하지 않습니다/);
  // Not a modal, and the tab stays connected.
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await page.evaluate(() => (window as unknown as Ctl).__ratatoskMock.stall(false));
  await expect(notice).toHaveCount(0, { timeout: 5000 });
  await expect(hostDot).not.toHaveAttribute("data-tip", /응답하지 않습니다/);
  await expect(page.locator('.tab.on').first()).toHaveAttribute("data-tip", /연결됨/);
});
