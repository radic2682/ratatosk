import { dialog, expect, mock, open, test, view, waitRepo } from "./fixtures";
import type { Page } from "@playwright/test";

const picker = (page: Page) => page.locator(".picker");
const pathInput = (page: Page) => picker(page).getByRole("textbox", { name: "경로 입력" });
const entries = (page: Page) => picker(page).locator(".entry");
const entry = (page: Page, name: string) => picker(page).locator(".entry", { has: page.locator(".entry-name", { hasText: new RegExp(`^${name}$`) }) });
const cur = (page: Page) => picker(page).locator(".entry.cur .entry-name");
const firstTab = (page: Page) => view(page).locator(".titlebar [role=tab]").first();

test.describe("repo picker: browsing", () => {
  test("starts in the projects folder: folders and repos sorted, repos marked", async ({ page }) => {
    await open(page, "picker");
    await expect(pathInput(page)).toHaveValue("/home/dev/projects");
    const names = await picker(page).locator(".entry-name").allTextContents();
    expect(names).toEqual(["empty-repo", "firmware", "ml-pipeline", "octopus", "ratatosk", "archive", "playground", "README.md"]);
    await expect(entry(page, "ratatosk").locator(".chip")).toHaveText("저장소");
    await expect(entry(page, "archive").locator(".chip")).toHaveCount(0);
    await expect(entry(page, "README.md")).toHaveClass(/file/);
    const crumbs = picker(page).locator(".crumbs .crumb");
    await expect(crumbs).toHaveText(["/", "home", "dev", "projects"]);
    await expect(crumbs.last()).toHaveClass(/last/);
  });

  test("clicking a folder enters it; files do nothing; empty folder shows a hint", async ({ page }) => {
    await open(page, "picker");
    await entry(page, "playground").click();
    await expect(pathInput(page)).toHaveValue("/home/dev/projects/playground");
    await expect(picker(page).locator(".crumbs .crumb")).toHaveText(["/", "home", "dev", "projects", "playground"]);
    await entry(page, "main.c").click();
    await expect(pathInput(page)).toHaveValue("/home/dev/projects/playground");
    await expect(entry(page, "main.c")).toHaveClass(/cur/);
    await entry(page, "scratch").click();
    await expect(pathInput(page)).toHaveValue("/home/dev/projects/playground/scratch");
    await expect(picker(page).getByText("빈 폴더입니다")).toBeVisible();
  });

  test("breadcrumbs, up and home buttons navigate", async ({ page }) => {
    await open(page, "picker");
    await entry(page, "playground").click();
    await entry(page, "scratch").click();
    await picker(page).locator(".crumb", { hasText: "dev" }).click();
    await expect(pathInput(page)).toHaveValue("/home/dev");
    await expect(entry(page, "projects")).toBeVisible();
    await entry(page, "projects").click();
    await expect(pathInput(page)).toHaveValue("/home/dev/projects");
    await picker(page).getByRole("button", { name: "위 폴더" }).click();
    await expect(pathInput(page)).toHaveValue("/home/dev");
    await picker(page).locator(".crumbs .crumb", { hasText: /^\/$/ }).click();
    await expect(pathInput(page)).toHaveValue("/");
    await expect(entries(page)).toHaveCount(4);
    await expect(picker(page).getByRole("button", { name: "위 폴더" })).toBeDisabled();
    await picker(page).locator(".picker-bar").getByRole("button", { name: "홈 폴더" }).click();
    await expect(pathInput(page)).toHaveValue("/home/dev");
  });

  test("side list jumps to the home folder and suggested places", async ({ page }) => {
    await open(page, "picker");
    const side = picker(page).locator(".picker-side");
    await side.getByRole("button", { name: "/srv/git" }).click();
    await expect(pathInput(page)).toHaveValue("/srv/git");
    await expect(entry(page, "infra")).toHaveClass(/repo/);
    await side.getByRole("button", { name: "홈 폴더" }).click();
    await expect(pathInput(page)).toHaveValue("/home/dev");
    await expect(side.getByText("아직 없습니다.")).toBeVisible();
  });

  test("keyboard: arrows move the cursor, Enter enters a folder, Backspace goes up", async ({ page }) => {
    await open(page, "picker");
    const list = picker(page).getByRole("listbox", { name: "폴더 목록" });
    await list.focus();
    await expect(cur(page)).toHaveText("empty-repo");
    await list.press("ArrowDown");
    await expect(cur(page)).toHaveText("firmware");
    await list.press("ArrowUp");
    await list.press("ArrowUp");
    await expect(cur(page)).toHaveText("empty-repo");
    for (let i = 0; i < 20; i++) await list.press("ArrowDown");
    await expect(cur(page)).toHaveText("README.md");
    await list.press("ArrowUp");
    await list.press("ArrowUp");
    await expect(cur(page)).toHaveText("archive");
    await list.press("Enter");
    await expect(pathInput(page)).toHaveValue("/home/dev/projects/archive");
    await expect(cur(page)).toHaveText("old-site");
    await list.press("Backspace");
    await expect(pathInput(page)).toHaveValue("/home/dev/projects");
    for (let i = 0; i < 20; i++) await list.press("ArrowDown");
    await list.press("Enter");
    await expect(pathInput(page)).toHaveValue("/home/dev/projects");
  });

  test("keyboard: Enter on a repo opens it", async ({ page }) => {
    await open(page, "picker");
    const list = picker(page).getByRole("listbox", { name: "폴더 목록" });
    await list.focus();
    await list.press("ArrowDown");
    await list.press("Enter");
    await waitRepo(page);
    await expect(firstTab(page)).toContainText("firmware");
  });

  test("path field: Enter goes to the typed path, ~ expands, wrong path shows the error", async ({ page }) => {
    await open(page, "picker");
    await pathInput(page).fill("/srv");
    await pathInput(page).press("Enter");
    await expect(pathInput(page)).toHaveValue("/srv");
    await expect(entry(page, "git")).toBeVisible();
    await pathInput(page).fill("~/notes");
    await pathInput(page).press("Enter");
    await expect(pathInput(page)).toHaveValue("/home/dev/notes");
    await expect(entry(page, "ideas.md")).toBeVisible();
    await pathInput(page).fill("/no/such/place");
    await pathInput(page).press("Enter");
    await expect(picker(page).getByText("폴더를 열지 못했습니다")).toBeVisible();
    await expect(picker(page).getByText("권한이 없거나 없는 경로일 수 있습니다.")).toBeVisible();
    await expect(entries(page)).toHaveCount(0);
    await expect(pathInput(page)).toHaveValue("/no/such/place");
    await picker(page).getByRole("button", { name: "자세히" }).click();
    await expect(picker(page)).toContainText("No such file or directory");
    await picker(page).locator(".crumb", { hasText: /^\/$/ }).click();
    await expect(entry(page, "home")).toBeVisible();
    await expect(picker(page).getByText("폴더를 열지 못했습니다")).toHaveCount(0);
  });

  test("retry after a wrong path re-lists the same path", async ({ page }) => {
    await open(page, "picker");
    await pathInput(page).fill("/nope");
    await pathInput(page).press("Enter");
    await picker(page).getByRole("button", { name: "다시 시도" }).click();
    await expect(picker(page).getByText("폴더를 열지 못했습니다")).toBeVisible();
    await expect(pathInput(page)).toHaveValue("/nope");
  });
});

test.describe("repo picker: opening repos", () => {
  test("double-click on a repo opens it; single click only selects", async ({ page }) => {
    await open(page, "picker");
    await entry(page, "octopus").click();
    await expect(entry(page, "octopus")).toHaveClass(/cur/);
    await expect(picker(page)).toBeVisible();
    await entry(page, "octopus").dblclick();
    await waitRepo(page);
    await expect(firstTab(page)).toContainText("octopus");
  });

  test("the row's 열기 button opens the repo", async ({ page }) => {
    await open(page, "picker");
    await entry(page, "ratatosk").getByRole("button", { name: "열기" }).click();
    await waitRepo(page);
    await expect(firstTab(page)).toContainText("ratatosk");
  });

  test("a repo folder itself shows the 'this folder is a repository' bar", async ({ page }) => {
    await open(page, "picker");
    await expect(picker(page).locator(".repo-here")).toHaveCount(0);
    await pathInput(page).fill("~/projects/octopus");
    await pathInput(page).press("Enter");
    const bar = picker(page).locator(".repo-here");
    await expect(bar).toContainText("이 폴더는 저장소입니다");
    await bar.getByRole("button", { name: "열기" }).click();
    await waitRepo(page);
    await expect(firstTab(page)).toContainText("octopus");
  });

  test("a recent repo that is not a repository any more shows the open error", async ({ page }) => {
    await open(page, "picker", { storage: { "ratatosk.recent": [{ target: "dev-server", path: "/home/dev/projects/gone", name: "gone", branch: "main", at: Date.parse("2026-11-14T10:00:00Z") }] } });
    const side = picker(page).locator(".picker-side");
    await side.getByRole("button", { name: /gone/ }).click();
    const alert = picker(page).getByRole("alert");
    await expect(alert).toContainText("저장소를 열지 못했습니다.");
    await alert.getByRole("button", { name: "자세히" }).click();
    await expect(alert).toContainText("not a git repository");
    await expect(picker(page)).toBeVisible();
    await entry(page, "ratatosk").getByRole("button", { name: "열기" }).click();
    await waitRepo(page);
  });

  test("recent repos list opens a repo", async ({ page }) => {
    await open(page, "picker", { storage: { "ratatosk.recent": [{ target: "dev-server", path: "/home/dev/projects/ml-pipeline", name: "ml-pipeline", branch: "dev", at: Date.parse("2026-11-14T10:00:00Z") }] } });
    const rec = picker(page).locator(".side-link.recent");
    await expect(rec).toContainText("ml-pipeline");
    await expect(rec).toContainText("dev");
    await rec.click();
    await waitRepo(page);
  });
});

test.describe("repo picker: find repos", () => {
  test("scan lists repos up to three levels down, open from results, close", async ({ page }) => {
    await open(page, "picker");
    await picker(page).getByRole("button", { name: "저장소 찾기" }).click();
    const found = picker(page).locator(".found");
    await expect(found).toContainText("저장소 6개를 찾았습니다");
    await expect(found).toContainText("~/projects");
    const items = found.locator(".found-i");
    await expect(items).toHaveText(["ratatosk", "ml-pipeline", "firmware", "empty-repo", "octopus", "archive/old-site"]);
    await found.getByRole("button", { name: "닫기" }).click();
    await expect(found).toHaveCount(0);
    await picker(page).getByRole("button", { name: "저장소 찾기" }).click();
    await expect(found.locator(".found-i").first()).toBeVisible();
    await found.locator(".found-i", { hasText: "archive/old-site" }).click();
    await waitRepo(page);
    await expect(firstTab(page)).toContainText("old-site");
  });

  test("scan shows a searching state first", async ({ page }) => {
    await open(page, "picker");
    await mock(page, "setSlow", true);
    await picker(page).getByRole("button", { name: "저장소 찾기" }).click();
    await expect(picker(page).locator(".found")).toContainText("저장소를 찾는 중");
    await expect(picker(page).locator(".found")).toContainText("저장소 6개를 찾았습니다");
  });

  test("scan of a folder without repos says so", async ({ page }) => {
    await open(page, "picker");
    await entry(page, "playground").click();
    await picker(page).getByRole("button", { name: "저장소 찾기" }).click();
    const found = picker(page).locator(".found");
    await expect(found).toContainText("저장소 0개를 찾았습니다");
    await expect(found).toContainText("세 단계 아래까지 저장소가 없습니다.");
  });
});

test.describe("repo picker: clone and init", () => {
  test("clone: name follows the URL, validates, shows progress, then opens the repo", async ({ page }) => {
    await page.addInitScript(() => {
      const seen: string[] = [];
      (window as unknown as { __clone: string[] }).__clone = seen;
      new MutationObserver(() => {
        const t = document.querySelector(".clone-progress")?.textContent;
        if (t && seen[seen.length - 1] !== t) seen.push(t);
      }).observe(document, { subtree: true, childList: true, characterData: true });
    });
    await open(page, "picker");
    await picker(page).getByRole("button", { name: "Clone", exact: true }).click();
    const d = dialog(page);
    const go = d.getByRole("button", { name: "Clone", exact: true });
    await expect(go).toBeDisabled();
    await expect(d.getByText("/home/dev/projects 안에 만듭니다.")).toBeVisible();
    await d.getByLabel("저장소 주소").fill("git@git.example.com:team/widgets.git");
    await expect(d.getByLabel("폴더 이름")).toHaveValue("widgets");
    await d.getByLabel("폴더 이름").fill("bad name!");
    await expect(d.getByText("쓸 수 없는 이름입니다")).toBeVisible();
    await expect(go).toBeDisabled();
    await d.getByLabel("폴더 이름").fill("widgets");
    await expect(go).toBeEnabled();
    await go.click();
    await waitRepo(page);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(firstTab(page)).toContainText("widgets");
    const seen = (await page.evaluate(() => (window as unknown as { __clone: string[] }).__clone)).join("\n");
    expect(seen).toContain("Cloning into 'widgets'...");
    expect(seen).toContain("Receiving objects");
  });

  test("clone into an existing repo folder shows the error with details", async ({ page }) => {
    await open(page, "picker");
    await picker(page).getByRole("button", { name: "Clone", exact: true }).click();
    const d = dialog(page);
    await d.getByLabel("저장소 주소").fill("git@git.example.com:team/ratatosk.git");
    await d.getByLabel("저장소 주소").press("Enter");
    const alert = d.getByRole("alert");
    await expect(alert).toContainText("Clone하지 못했습니다.");
    // Not a credentials problem: no credentials hint.
    await expect(alert).not.toContainText("인증 설정");
    await alert.getByRole("button", { name: "자세히" }).click();
    await expect(alert).toContainText("already exists and is not an empty directory");
    await expect(d.getByLabel("저장소 주소")).toBeEnabled();
    await d.getByLabel("폴더 이름").fill("ratatosk-2");
    await d.getByRole("button", { name: "Clone", exact: true }).click();
    await waitRepo(page);
  });

  test("clone errors: a checkout failure and a credentials failure each get their own hint", async ({ page }) => {
    await open(page, "picker");
    await picker(page).getByRole("button", { name: "Clone", exact: true }).click();
    const d = dialog(page);
    await d.getByLabel("저장소 주소").fill("git@git.example.com:team/checkout-fail.git");
    await d.getByLabel("저장소 주소").press("Enter");
    const alert = d.getByRole("alert");
    await expect(alert).toContainText("받아 왔지만 파일을 꺼내지 못했습니다. 이 컴퓨터에서 쓸 수 없는 파일 이름이 있을 수 있습니다.");
    await expect(alert).not.toContainText("인증 설정");
    await alert.getByRole("button", { name: "자세히" }).click();
    await expect(alert).toContainText("invalid path");
    await d.getByLabel("저장소 주소").fill("git@git.example.com:team/auth-fail.git");
    await d.getByLabel("저장소 주소").press("Enter");
    await expect(alert).toContainText("주소와 서버의 인증 설정을 확인하세요.");
    await expect(alert).not.toContainText("파일을 꺼내지");
  });

  test("취소 closes the dialog; 중단 stops a running clone and keeps the dialog", async ({ page }) => {
    await open(page, "picker");
    await picker(page).getByRole("button", { name: "Clone", exact: true }).click();
    await dialog(page).getByRole("button", { name: "취소" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);

    await mock(page, "setSlow", true);
    await picker(page).getByRole("button", { name: "Clone", exact: true }).click();
    const d = dialog(page);
    await d.getByLabel("저장소 주소").fill("git@git.example.com:team/slow.git");
    await d.getByRole("button", { name: "Clone", exact: true }).click();
    await expect(d.getByRole("button", { name: "Clone하는 중" })).toBeDisabled();
    await expect(d.getByLabel("저장소 주소")).toBeDisabled();
    await expect(d.locator(".clone-progress")).toBeVisible();
    await d.getByRole("button", { name: "중단" }).click();
    await expect(d.getByRole("button", { name: "Clone", exact: true })).toBeEnabled();
    await expect(d.locator(".clone-progress")).toHaveCount(0);
    await expect(d.getByRole("alert")).toHaveCount(0);
    await mock(page, "setSlow", false);
    await d.getByRole("button", { name: "취소" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(entry(page, "slow")).toHaveCount(0);
  });

  test("new repository: validates the name, creates the folder and opens an empty repo", async ({ page }) => {
    await open(page, "picker");
    await picker(page).getByRole("button", { name: "새 저장소" }).click();
    const d = dialog(page);
    await expect(d).toContainText("~/projects 안에 폴더를 만들고 git init을 합니다.");
    const name = d.getByLabel("폴더 이름");
    await name.fill("한글");
    await expect(d.getByText("쓸 수 없는 이름입니다")).toBeVisible();
    await expect(d.getByRole("button", { name: "만들기" })).toBeDisabled();
    await name.fill("fresh-repo");
    await d.getByRole("button", { name: "만들기" }).click();
    await waitRepo(page);
    await expect(firstTab(page)).toContainText("fresh-repo");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("new repository over an existing repo name shows the error", async ({ page }) => {
    await open(page, "picker");
    await picker(page).getByRole("button", { name: "새 저장소" }).click();
    await dialog(page).getByLabel("폴더 이름").fill("ratatosk");
    await dialog(page).getByRole("button", { name: "만들기" }).click();
    await expect(picker(page).getByRole("alert")).toContainText("저장소를 열지 못했습니다.");
  });
});

test.describe("repo picker: server", () => {
  test("다른 서버 goes back to the connect screen", async ({ page }) => {
    await open(page, "picker");
    await picker(page).getByRole("button", { name: "다른 서버" }).click();
    await expect(page.getByRole("heading", { name: "서버에 연결" })).toBeVisible();
    await expect(picker(page)).toHaveCount(0);
  });

  test("dropped connection shows the offline banner, disables actions, and reconnect restores them", async ({ page }) => {
    await open(page, "picker");
    await mock(page, "drop");
    const banner = picker(page).locator(".offline");
    await expect(banner).toContainText("서버 연결이 끊겼습니다.");
    await expect(banner).toContainText("다시 연결하면 그대로 이어집니다.");
    for (const n of ["저장소 찾기", "새 저장소"]) await expect(picker(page).getByRole("button", { name: n })).toBeDisabled();
    await expect(picker(page).getByRole("button", { name: "Clone", exact: true })).toBeDisabled();
    await expect(entry(page, "ratatosk").getByRole("button", { name: "열기" })).toBeDisabled();
    await banner.getByRole("button", { name: "자세히" }).click();
    await expect(dialog(page)).toContainText("다시 연결하세요.");
    await page.keyboard.press("Escape");
    await banner.getByRole("button", { name: "다시 연결" }).click();
    await expect(picker(page).locator(".offline")).toHaveCount(0, { timeout: 10_000 });
    await expect(picker(page).getByRole("button", { name: "저장소 찾기" })).toBeEnabled();
    await entry(page, "ratatosk").getByRole("button", { name: "열기" }).click();
    await waitRepo(page);
  });
});
