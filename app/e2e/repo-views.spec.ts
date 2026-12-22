// The repo view keeping up with a repository that changes under it: the 커밋 정보 tab, the
// file history and the early conflict check.
import type { Page } from "@playwright/test";
import { expect, menu, mock, open, pick, rows, test, view } from "./fixtures";
import { openPlain, tb } from "./gitops";

type MockWin = { __ratatoskMock: { requests: Record<string, unknown>[]; addCommits: (n: number) => void } };
const sent = (page: Page, type: string) => page.evaluate((t) => (window as unknown as MockWin).__ratatoskMock.requests.filter((r) => r.type === t), type);
const addCommits = (page: Page, n: number) => page.evaluate((k) => (window as unknown as MockWin).__ratatoskMock.addCommits(k), n);

test("the 커밋 정보 tab returns to the same commit after new ones arrived", async ({ page }) => {
  await openPlain(page);
  const target = rows(page).nth(4);
  const title = ((await target.locator(".c-msg").textContent()) ?? "").trim();
  await target.click();
  const info = view(page).locator(".ci-title");
  await expect(info).toHaveText(title);
  await view(page).getByRole("tab", { name: "작업 중인 변경" }).click();
  await addCommits(page, 2);
  await expect(rows(page).nth(1)).toContainText("Remote commit");
  await view(page).getByRole("tab", { name: "커밋 정보" }).click();
  await expect(info).toHaveText(title);
  await expect(view(page).locator(".graph-pane [role=row][aria-selected=true]")).toContainText(title);
});

test("opening another file's history drops the previous file's rows at once", async ({ page }) => {
  await open(page, "history");
  const sv = page.getByRole("region", { name: "파일 기록" });
  await expect(sv.locator(".hist").first()).toBeVisible();
  await mock(page, "setSlow", true);
  await view(page).getByRole("option").filter({ hasText: "canvas.ts" }).click({ button: "right" });
  await pick(page, "파일 기록");
  await expect(menu(page)).toHaveCount(0);
  await expect(sv.locator(".sv-sub")).toContainText("canvas.ts");
  await expect(sv.locator(".hist")).toHaveCount(0);
  await expect(sv.locator(".sv-list")).toContainText("불러오는 중");
  await expect(sv.locator(".hist").first()).toBeVisible();
});

test("after a Fetch the conflict check compares the new remote tips", async ({ page }) => {
  await openPlain(page);
  await expect(view(page).locator(".ov-chip")).toBeVisible({ timeout: 12_000 });
  const before = (await sent(page, "compare")).map((r) => String(r.from));
  await tb(page, "원격의 새 커밋 받아 오기").click();
  // The new tips are only known after the refs were read again.
  await expect.poll(async () => (await sent(page, "compare")).map((r) => String(r.from)).filter((f) => !before.includes(f)).length, { timeout: 12_000 }).toBeGreaterThan(0);
});
