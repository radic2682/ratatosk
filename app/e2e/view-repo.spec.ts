// 그래프로 열기: a repository of a connected account opens read-only, without a folder.
// `&repos` connects two mock accounts; `&viewerr` fails the first read with a login error and
// `&viewslow` keeps it running so 취소 can be tried. Nothing here talks to a network.
import type { Page } from "@playwright/test";
import { dialog, expect, menu, open, rows, test, view, waitRepo } from "./fixtures";

const section = (page: Page) => page.getByRole("region", { name: "내 저장소" });
const repoRow = (page: Page, name: string) => section(page).getByRole("option").filter({ hasText: name });
const bar = (page: Page) => view(page).getByRole("region", { name: "읽기 전용" });
const requests = (page: Page) => page.evaluate(() => (window as unknown as { __ratatoskMock: { requests: { type: string }[] } }).__ratatoskMock.requests.map((r) => r.type));

async function openView(page: Page, name = "dev/dotfiles", flags: string[] = ["repos"]) {
  await open(page, null, { flags });
  await repoRow(page, name).click();
}

test.describe("read-only view of an account repository", () => {
  test("a click opens it read-only: the graph, and nothing that writes", async ({ page }) => {
    await openView(page);
    await waitRepo(page);
    await expect(bar(page)).toBeVisible();
    await expect(bar(page).getByText("읽기 전용")).toBeVisible();
    await expect(bar(page).getByText("dev/dotfiles")).toBeVisible();
    await expect(bar(page).getByRole("button", { name: "Clone" })).toBeVisible();
    await expect(bar(page).getByRole("button", { name: "웹에서 열기" })).toBeVisible();
    // The tab is named after the repository and marked.
    await expect(view(page).locator(".titlebar [role=tab]").first()).toContainText("dotfiles");
    await expect(view(page).locator(".titlebar .tab-badge")).toHaveText("읽기 전용");
    // Reading stays: commit list, commit details, branches.
    expect(await rows(page).count()).toBeGreaterThan(3);
    await expect(view(page).locator(".panel")).toContainText("커밋 정보");
    // No working tree panel, commit box, staging, push, pull, stash, terminal, new branch.
    await expect(view(page).getByLabel("커밋 메시지")).toHaveCount(0);
    await expect(view(page).getByRole("tab", { name: /작업 중인 변경|작업 폴더 없음/ })).toHaveCount(0);
    await expect(view(page).getByRole("button", { name: /스테이징/ })).toHaveCount(0);
    const toolbar = view(page).locator(".toolbar");
    await expect(toolbar.getByRole("button", { name: /Push|Pull|올리기|받아서|Stash|터미널|새 브랜치/ })).toHaveCount(0);
    await expect(toolbar.getByRole("button", { name: /Fetch|새 커밋 받아/ }).first()).toBeEnabled();
    await expect(view(page).locator(".side").getByRole("button", { name: "새 브랜치" })).toHaveCount(0);
    await expect(view(page).locator(".side")).not.toContainText("Stash");
    // The mock was never asked for the work tree.
    const sent = await requests(page);
    expect(sent).not.toContain("status");
    expect(sent).not.toContain("undoInfo");
  });

  test("the commit list works: picking a row shows its details", async ({ page }) => {
    await openView(page);
    await waitRepo(page);
    await rows(page).nth(2).click();
    await expect(view(page).locator(".panel .ptab.on")).toHaveText("커밋 정보");
    await expect(view(page).locator(".panel")).toContainText("바뀐 파일");
  });

  test("the context menu keeps only what reads", async ({ page }) => {
    await openView(page);
    await waitRepo(page);
    await rows(page).nth(2).click({ button: "right" });
    const m = menu(page);
    await expect(m.getByRole("menuitem", { name: "SHA 복사" })).toBeVisible();
    await expect(m.getByRole("menuitem", { name: "메시지 복사" })).toBeVisible();
    for (const write of [/전환/, /브랜치 만들기/, /태그 붙이기/, /Cherry-pick/, /Revert/, /Reset|Soft|Mixed|Hard/, /커밋 정리/]) {
      await expect(m.getByRole("menuitem", { name: write })).toHaveCount(0);
    }
  });

  test("a branch in the sidebar goes to its commit instead of switching", async ({ page }) => {
    await openView(page);
    await waitRepo(page);
    const branches = view(page).locator(".side").getByRole("treeitem");
    await branches.first().click({ button: "right" });
    await expect(menu(page).getByRole("menuitem", { name: "이름 복사" })).toBeVisible();
    await expect(menu(page).getByRole("menuitem", { name: /^전환|Merge|Rebase|지우기|이름 바꾸기|Push/ })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await branches.nth(1).dblclick();
    await expect(dialog(page)).toHaveCount(0);
    expect(await requests(page)).not.toContain("checkout");
  });

  test("Fetch reads the copy again and rebuilds the graph", async ({ page }) => {
    await openView(page);
    await waitRepo(page);
    await view(page).locator(".toolbar").getByRole("button", { name: /Fetch|새 커밋 받아/ }).first().click();
    await expect.poll(() => requests(page)).toContain("setGraphFilter");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(await requests(page)).not.toContain("fetch");
  });

  test("Clone asks where, on a new tab, and the view stays open", async ({ page }) => {
    await openView(page);
    await waitRepo(page);
    await bar(page).getByRole("button", { name: "Clone" }).click();
    const d = dialog(page);
    await expect(d).toContainText("어디에 Clone할까요?");
    await expect(d).toContainText("dev/dotfiles");
    await d.getByRole("button", { name: /이 컴퓨터/ }).click();
    await expect(page.locator(".picker")).toBeVisible();
    await expect(dialog(page).getByLabel("저장소 주소")).toHaveValue("git@github.com:dev/dotfiles.git");
    // The read-only tab is still there.
    await expect(page.locator(".tabview .titlebar [role=tab]").first()).toContainText("dotfiles");
  });

  test("Clone stays available on the connect screen's rows", async ({ page }) => {
    await open(page, null, { flags: ["repos"] });
    const row = repoRow(page, "dev/notes");
    await row.hover();
    await row.getByRole("button", { name: /Clone/ }).click();
    await expect(dialog(page)).toContainText("어디에 Clone할까요?");
    await expect(dialog(page)).toContainText("dev/notes");
    await expect(page.locator(".picker")).toHaveCount(0);
  });

  test("Enter opens the active row, Shift+Enter clones it", async ({ page }) => {
    await open(page, null, { flags: ["repos"] });
    const search = section(page).getByRole("combobox", { name: "저장소 검색" });
    await search.fill("dotfiles");
    // The list is read first; Enter before that has nothing to act on.
    await expect(repoRow(page, "dev/dotfiles")).toBeVisible();
    await search.press("Shift+Enter");
    await expect(dialog(page)).toContainText("어디에 Clone할까요?");
    await dialog(page).getByRole("button", { name: "취소" }).click();
    await search.press("Enter");
    await waitRepo(page);
    await expect(bar(page)).toContainText("dev/dotfiles");
  });

  test("취소 while it is being fetched goes back to the connect screen", async ({ page }) => {
    await openView(page, "dev/dotfiles", ["repos", "viewslow"]);
    const status = page.getByRole("status").filter({ hasText: "가져오는 중" });
    await expect(status).toContainText("dev/dotfiles");
    await status.getByRole("button", { name: "취소" }).click();
    await expect(page.getByRole("heading", { name: "서버에 연결" })).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "가져오는 중" })).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(section(page).getByRole("option").first()).toBeEnabled();
  });

  test("a failed fetch says why, with git's words under 자세히, and 다시 시도 works", async ({ page }) => {
    await openView(page, "dev/dotfiles", ["repos", "viewerr"]);
    const alert = page.getByRole("alert");
    await expect(alert).toContainText("토큰이 맞지 않거나 만료되었습니다.");
    await alert.getByRole("button", { name: "자세히" }).click();
    await expect(alert).toContainText("Authentication failed");
    await alert.getByRole("button", { name: "다시 시도" }).click();
    await waitRepo(page);
    await expect(bar(page)).toContainText("dev/dotfiles");
  });

  test("opening the same repository again goes to its tab", async ({ page }) => {
    await openView(page);
    await waitRepo(page);
    await page.keyboard.press("Control+t");
    await expect(page.getByRole("heading", { name: "서버에 연결" })).toBeVisible();
    await repoRow(page, "dev/dotfiles").click();
    await expect(page.locator(".tabview:not([hidden]) .view-bar")).toBeVisible();
    await expect(page.locator(".tabview .view-bar")).toHaveCount(1);
  });

  test("a read-only tab is not remembered for the next start", async ({ page }) => {
    await openView(page);
    await waitRepo(page);
    const stored = await page.evaluate(() => JSON.stringify(Object.fromEntries(Object.entries(localStorage))));
    expect(stored).not.toContain("view-cache");
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("ratatosk.session") ?? "null"))).toBeNull();
  });
});
