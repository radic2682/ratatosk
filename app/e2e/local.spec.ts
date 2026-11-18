// "이 컴퓨터": repositories on the machine the app runs on, with Windows-style paths
// (mock bridge; made-up folders under C:\Users\dev).
import type { Page } from "@playwright/test";
import { dialog, expect, open, test, view, waitRepo } from "./fixtures";

const picker = (page: Page) => page.locator(".picker");
const pathInput = (page: Page) => picker(page).getByRole("textbox", { name: "경로 입력" });
const entry = (page: Page, name: string) => picker(page).locator(".entry", { has: page.locator(".entry-name", { hasText: new RegExp(`^${name}$`) }) });
const localRow = (page: Page) => page.locator(".local-row .host");
const firstTab = (page: Page) => view(page).locator(".titlebar [role=tab]").first();

const HOME = "C:\\Users\\dev";
const RATATOSK = `${HOME}\\projects\\ratatosk`;

async function openPicker(page: Page) {
  await open(page, null);
  await localRow(page).click();
  await expect(picker(page)).toBeVisible();
  await expect(pathInput(page)).toHaveValue(HOME);
}

test.describe("this computer: home screen", () => {
  test("is the first row, above the ssh servers, with no ssh fields", async ({ page }) => {
    await open(page, null);
    const row = localRow(page);
    await expect(row).toContainText("이 컴퓨터");
    await expect(row).toContainText("ssh 없이 이 컴퓨터의 폴더를 엽니다");
    // above the ssh hosts, and not one of them: no connection-mode menu, no hover actions
    const hostsTop = (await page.locator("section[data-tour=hosts] h3").boundingBox())!.y;
    expect((await row.boundingBox())!.y).toBeLessThan(hostsTop);
    await expect(page.locator(".local-row").getByRole("button", { name: "연결 방식" })).toHaveCount(0);
    await expect(page.locator(".host-row")).toHaveCount(5);
  });

  test("shows up even when ssh config has no servers", async ({ page }) => {
    await open(page, "nohosts", { waitFor: "connect" });
    await expect(localRow(page)).toBeVisible();
    await expect(page.getByText("~/.ssh/config에 서버가 없습니다")).toBeVisible();
  });
});

test.describe("this computer: folder browser", () => {
  test("starts in the profile folder with Windows paths and a drive crumb", async ({ page }) => {
    await openPicker(page);
    await expect(firstTab(page)).toContainText("이 컴퓨터");
    const crumbs = picker(page).locator(".crumbs .crumb");
    await expect(crumbs).toHaveText(["", "C:", "Users", "dev"]);
    await expect(crumbs.last()).toHaveClass(/last/);
    await entry(page, "projects").click();
    await expect(pathInput(page)).toHaveValue(`${HOME}\\projects`);
    await expect(entry(page, "ratatosk")).toHaveClass(/repo/);
    await expect(entry(page, "ratatosk").locator(".chip")).toHaveText("저장소");
    // the side list names the home folder and the suggested projects folder
    const side = picker(page).locator(".picker-side");
    await expect(side).toContainText(`${HOME}\\projects`);
  });

  test("up goes to the drive root and then to the list of drives; a drive can be picked", async ({ page }) => {
    await openPicker(page);
    const up = picker(page).getByRole("button", { name: "위 폴더" });
    await up.click();
    await expect(pathInput(page)).toHaveValue("C:\\Users");
    await up.click();
    await expect(pathInput(page)).toHaveValue("C:\\");
    await expect(entry(page, "Program Files")).toBeVisible();
    await up.click();
    await expect(pathInput(page)).toHaveValue("");
    await expect(picker(page).locator(".entry-name")).toHaveText(["C:", "D:"]);
    await expect(up).toBeDisabled();
    // nothing to clone into or search at the drive list
    for (const n of ["저장소 찾기", "새 저장소"]) await expect(picker(page).getByRole("button", { name: n })).toBeDisabled();
    await entry(page, "D:").click();
    await expect(pathInput(page)).toHaveValue("D:\\");
    await expect(picker(page).locator(".crumbs .crumb")).toHaveText(["", "D:"]);
    await entry(page, "Archive").click();
    await expect(entry(page, "old-notes")).toHaveClass(/repo/);
  });

  test("breadcrumbs and a typed path work with backslashes and a bare drive letter", async ({ page }) => {
    await openPicker(page);
    await picker(page).locator(".crumb", { hasText: "Users" }).click();
    await expect(pathInput(page)).toHaveValue("C:\\Users");
    await picker(page).locator(".crumb", { hasText: "C:" }).click();
    await expect(pathInput(page)).toHaveValue("C:\\");
    await pathInput(page).fill("D:");
    await pathInput(page).press("Enter");
    await expect(pathInput(page)).toHaveValue("D:\\");
    await pathInput(page).fill("C:\\no\\such\\folder");
    await pathInput(page).press("Enter");
    await expect(picker(page).getByText("폴더를 열지 못했습니다")).toBeVisible();
    await picker(page).getByRole("button", { name: "홈 폴더" }).first().click();
    await expect(pathInput(page)).toHaveValue(HOME);
  });

  test("finds repositories below a folder and lists them relative to it", async ({ page }) => {
    await openPicker(page);
    await picker(page).getByRole("button", { name: "저장소 찾기" }).click();
    const found = picker(page).locator(".found");
    await expect(found).toContainText("저장소 3개를 찾았습니다");
    await expect(found.locator(".found-i .mono")).toHaveText(["projects\\empty-repo", "projects\\ratatosk", "projects\\sensor-hub"]);
  });

  test("a new folder and a clone are created inside the open folder", async ({ page }) => {
    await openPicker(page);
    await entry(page, "projects").click();
    await picker(page).getByRole("button", { name: "새 저장소" }).click();
    const d = dialog(page);
    await expect(d).toContainText(`${HOME}\\projects`.replace(HOME, "~") + " 안에 폴더를 만들고 git init을 합니다.");
    await d.getByLabel("폴더 이름").fill("fresh-repo");
    await d.getByRole("button", { name: "만들기" }).click();
    await waitRepo(page);
    await expect(firstTab(page)).toContainText("fresh-repo");
    const requests = await page.evaluate(() => (window as unknown as { __ratatoskMock: { requests: { type: string; path?: string }[] } }).__ratatoskMock.requests.filter((r) => r.type === "init"));
    expect(requests).toEqual([{ type: "init", path: `${HOME}\\projects\\fresh-repo` }]);
  });

  test("clone to a local folder", async ({ page }) => {
    await openPicker(page);
    await entry(page, "projects").click();
    await picker(page).getByRole("button", { name: "Clone", exact: true }).click();
    const d = dialog(page);
    await d.getByLabel("저장소 주소").fill("git@git.example.com:team/widgets.git");
    await expect(d.getByLabel("폴더 이름")).toHaveValue("widgets");
    await d.getByRole("button", { name: "Clone", exact: true }).click();
    await waitRepo(page);
    await expect(firstTab(page)).toContainText("widgets");
    const clones = await page.evaluate(() => (window as unknown as { __ratatoskMock: { requests: { type: string; dir?: string }[] } }).__ratatoskMock.requests.filter((r) => r.type === "clone"));
    expect(clones.map((c) => c.dir)).toEqual([`${HOME}\\projects\\widgets`]);
  });
});

test.describe("this computer: opening and remembering", () => {
  test("opens a repository, labels the tab 이 컴퓨터 and remembers it with its Windows path", async ({ page }) => {
    await openPicker(page);
    await entry(page, "projects").click();
    await entry(page, "ratatosk").getByRole("button", { name: "열기" }).click();
    await waitRepo(page);
    await expect(firstTab(page)).toContainText("ratatosk");
    await expect(firstTab(page)).toContainText("이 컴퓨터");
    const recent = await page.evaluate(() => JSON.parse(localStorage.getItem("ratatosk.recent") ?? "[]"));
    expect(recent).toHaveLength(1);
    expect(recent[0]).toMatchObject({ target: ":local", path: RATATOSK, name: "ratatosk" });
  });

  test("recent and pinned repositories on this computer say 이 컴퓨터 where the server name would be", async ({ page }) => {
    const at = Date.parse("2026-11-14T10:00:00Z");
    await open(page, null, {
      storage: {
        "ratatosk.recent": [
          { target: ":local", path: RATATOSK, name: "ratatosk", branch: "main", at },
          { target: "dev-server", path: "~/projects/api", name: "api", branch: "main", at: at - 60_000 },
        ],
        "ratatosk.pinnedRepos": [{ target: ":local", path: RATATOSK }],
      },
    });
    const rows = page.locator("section.recents .recent-row");
    await expect(rows).toHaveCount(2);
    await expect(rows.first()).toContainText("ratatosk");
    await expect(rows.first()).toContainText(`이 컴퓨터 · ${RATATOSK}`);
    await expect(rows.first().locator(".recent-pin")).toBeVisible();
    await expect(rows.nth(1)).toContainText("dev-server · ~/projects/api");
    await rows.first().locator(".host").click();
    await waitRepo(page);
    await expect(firstTab(page)).toContainText("이 컴퓨터");
  });

  test("a recent local repository is offered in the picker of the same computer only", async ({ page }) => {
    const at = Date.parse("2026-11-14T10:00:00Z");
    await open(page, null, {
      storage: {
        "ratatosk.recent": [
          { target: ":local", path: RATATOSK, name: "ratatosk", branch: "main", at },
          { target: "dev-server", path: "~/projects/api", name: "api", branch: "main", at },
        ],
      },
    });
    await localRow(page).click();
    const side = picker(page).locator(".picker-side");
    await expect(side.locator(".side-link.recent")).toHaveCount(1);
    await expect(side.locator(".side-link.recent")).toContainText("ratatosk");
    await side.locator(".side-link.recent").click();
    await waitRepo(page);
  });
});
