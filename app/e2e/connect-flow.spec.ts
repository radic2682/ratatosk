// Cancelling, failing and leaving a connect: where the tab goes and what it still remembers.
import { dialog, expect, mock, open, test, view, waitRepo } from "./fixtures";

const session = { tabs: [{ target: "dev-server", path: "/home/dev/projects/ratatosk" }], active: 0 };

test.describe("connect flow", () => {
  test("cancelling a restored tab keeps its repository, ready to click again", async ({ page }) => {
    await open(page, null, { storage: { "ratatosk.session": session } });
    await mock(page, "setSlow", true);
    await page.getByRole("button", { name: "다시 열기" }).click();
    await view(page).locator(".connecting").getByRole("button", { name: "취소" }).click();
    const card = view(page).locator(".restore");
    await expect(card).toContainText("ratatosk");
    await expect(card).toContainText("다시 연결하려면 누르세요");
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("ratatosk.session")!))).toEqual(session);
    await mock(page, "setSlow", false);
    await card.click();
    await waitRepo(page);
  });

  test("leaving the folder list while it reconnects does not come back to it", async ({ page }) => {
    await open(page, "picker");
    await mock(page, "drop");
    await mock(page, "setSlow", true);
    await page.locator(".offline").getByRole("button", { name: "다시 연결" }).click();
    await page.locator(".picker").getByRole("button", { name: "다른 서버" }).click();
    await expect(page.getByRole("heading", { name: "서버에 연결" })).toBeVisible();
    await page.waitForTimeout(2600);
    await expect(page.locator(".picker")).toHaveCount(0);
    await expect(page.locator(".connecting")).toHaveCount(0);
  });

  test("다시 시도 after a failed connect still opens the chosen Clone", async ({ page }) => {
    // A server used before that is not in the config: its first connect asks about the host key.
    const target = "dev@new-host.example.com";
    await open(page, null, { flags: ["repos"], storage: { "ratatosk.recent": [{ target, path: "~/x", name: "x", at: Date.parse("2026-11-14T10:00:00Z") }] } });
    const row = page.locator(".clone-repos.compact").getByRole("option").filter({ hasText: "dev/notes" });
    await row.hover();
    await row.getByRole("button", { name: /Clone/ }).click();
    await dialog(page).getByRole("button", { name: target }).click();
    await dialog(page).getByRole("button", { name: "취소" }).click();
    await page.getByRole("alert").getByRole("button", { name: "다시 시도" }).click();
    await dialog(page).getByRole("button", { name: "연결" }).click();
    await expect(page.locator(".picker")).toBeVisible();
    await expect(dialog(page).locator("#clone-url")).toHaveValue("git@github.com:dev/notes.git");
  });

  test("the note under the servers says where the program goes and how to avoid it", async ({ page }) => {
    await open(page, null);
    const note = page.locator(".connect-note");
    await note.getByRole("button", { name: "자세히" }).click();
    const about = page.locator(".connect-about");
    await expect(about).toContainText(/~\/\.ratatosk\/bin\/\d+\.\d+\.\d+\/ratatosk/);
    await expect(about).toContainText("rm -rf ~/.ratatosk");
    await about.getByRole("button", { name: "설정 열기" }).click();
    await expect(dialog(page)).toContainText("기본 연결 방식");
  });

  test("Enter on a button in the folder list presses that button", async ({ page }) => {
    await open(page, "picker");
    const list = page.locator(".picker-list");
    await page.getByRole("button", { name: "저장소 찾기" }).click();
    const close = list.locator(".found").getByRole("button", { name: "닫기" });
    await close.focus();
    await page.keyboard.press("Enter");
    await expect(list.locator(".found")).toHaveCount(0);
    // The cursor row (a repository) was not opened instead.
    await page.waitForTimeout(500);
    await expect(page.locator(".picker")).toBeVisible();
  });
});
