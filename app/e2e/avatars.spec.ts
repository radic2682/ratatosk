// Profile photos from connected accounts (설정 → 그래프 → 프로필 사진: 연결한 계정) against the mock
// forge: `#demo=forge` has an account for the repo's server (git.example.com), `main` has none.
// The mock answers like the backend: a photo only for remotes on a connected account's server.
import type { Page } from "@playwright/test";
import { dialog, expect as baseExpect, menu, open, test, view } from "./fixtures";

const expect = baseExpect.configure({ timeout: 12_000 });

/** localStorage seed for the photo source (strings are seeded raw, so encode it here). */
const pref = (p: string) => ({ storage: { "ratatosk.avatars": JSON.stringify(p) } });
const photos = (page: Page) => view(page).locator(".graph-pane .c-auth .av.photo");
const initials = (page: Page) => view(page).locator(".graph-pane .c-auth .av:not(.photo)");

async function openGraphSettings(page: Page) {
  await page.keyboard.press("Control+,");
  await expect(dialog(page)).toContainText("설정", { timeout: 20_000 });
  await dialog(page).getByRole("tab", { name: "그래프" }).click();
}
const select = (page: Page) => dialog(page).getByRole("button", { name: /^프로필 사진: / });
const setRow = (page: Page) => dialog(page).locator(".set-row").filter({ hasText: "프로필 사진" });
async function choose(page: Page, option: RegExp) {
  await select(page).click();
  await menu(page).getByRole("menuitemcheckbox", { name: option }).click();
}

test.describe("profile photos from connected accounts", () => {
  test("the repo's server has an account: photos show, Gravatar is never asked", async ({ page }) => {
    const gravatar: string[] = [];
    await page.route(/gravatar\.com/, (r) => {
      gravatar.push(r.request().url());
      return r.fulfill({ status: 404 });
    });
    await open(page, "forge", pref("forge"));
    await expect(photos(page).first()).toBeVisible();
    // Every fifth mock author has no photo: initials stay for them.
    await expect(initials(page).first()).toBeVisible();
    // The commit info header shows the photo too.
    const withPhoto = view(page).locator(".graph-pane [role=row]").filter({ has: page.locator(".av.photo") }).first();
    await withPhoto.click();
    await expect(view(page).locator(".av.lg.photo img")).toBeVisible();
    expect(gravatar).toHaveLength(0);
  });

  test("no account for the repo's server: initials only, and no fallback in account-only mode", async ({ page }) => {
    await open(page, "main", pref("forge"));
    await expect(initials(page).first()).toBeVisible();
    await page.waitForTimeout(1200);
    await expect(photos(page)).toHaveCount(0);
  });

  test("account, then Gravatar: falls back when there is no account", async ({ page }) => {
    await open(page, "main", pref("forgeGravatar"));
    await expect(photos(page).first()).toBeVisible();
  });

  test("settings: four sources, each says what is sent where; no account offers the accounts section", async ({ page }) => {
    await open(page, "main");
    await openGraphSettings(page);
    await expect(select(page)).toContainText("끄기");
    const row = setRow(page);
    await expect(row).toContainText("끄면 아무 요청도 보내지 않습니다.");
    await select(page).click();
    await expect(menu(page).getByRole("menuitemcheckbox")).toHaveText(["끄기", "Gravatar", "연결한 계정", "연결한 계정, 없으면 Gravatar"]);
    await page.keyboard.press("Escape");

    await choose(page, /^Gravatar$/);
    await expect(row).toContainText("MD5 해시를 gravatar.com에 보내");
    await expect(row.getByRole("button", { name: "계정 설정 열기" })).toHaveCount(0);

    await choose(page, /^연결한 계정$/);
    await expect(select(page)).toContainText("연결한 계정");
    await expect(row).toContainText("다른 서버로는 보내지 않습니다.");
    expect(await page.evaluate(() => localStorage.getItem("ratatosk.avatars"))).toBe('"forge"');
    await expect(row).toContainText("연결한 계정이 없습니다.");
    await expect(photos(page)).toHaveCount(0);

    await choose(page, /^연결한 계정, 없으면 Gravatar$/);
    await expect(row).toContainText("없으면 작성자 이메일의 MD5 해시를 gravatar.com에 보냅니다.");
    await row.getByRole("button", { name: "계정 설정 열기" }).click();
    await expect(dialog(page).getByRole("tab", { name: "계정" })).toHaveAttribute("aria-selected", "true");
  });

  test("with an account connected the settings note is gone", async ({ page }) => {
    await open(page, "forge", pref("forge"));
    await openGraphSettings(page);
    const row = setRow(page);
    await expect(row).toContainText("다른 서버로는 보내지 않습니다.");
    await expect(row.getByRole("button", { name: "계정 설정 열기" })).toHaveCount(0);
  });
});
