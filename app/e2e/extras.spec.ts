// Submodules, worktrees, gitflow and LFS locks. `#demo=extras` is the big repo plus submodules,
// LFS files with a lock held by someone else and a prunable worktree (see MockRepo.seedExtras).
import type { Page } from "@playwright/test";
import { dialog, expect as baseExpect, menu, open, pick, test, view } from "./fixtures";

// Several suites run in parallel on one dev server: allow slow moments.
const expect = baseExpect.configure({ timeout: 12_000 });

const side = (page: Page) => view(page).locator(".side");
const section = (page: Page, title: string) => side(page).locator(".sec").filter({ has: page.locator(".sh", { hasText: title }) });
const fileRow = (page: Page, name: string) => view(page).locator(".f").filter({ hasText: name }).first();
const tabs = (page: Page) => view(page).locator(".titlebar [role=tab]");

test.describe("submodules", () => {
  test("sidebar lists them with state, masked address and state words", async ({ page }) => {
    await open(page, "extras", { waitFor: "repo" });
    const sec = section(page, "하위 모듈");
    await expect(sec.locator(".side-n")).toHaveText("3");
    const lib = sec.locator(".row-s", { hasText: "vendor/lib" });
    const kit = sec.locator(".row-s", { hasText: "vendor/ui-kit" });
    const codec = sec.locator(".row-s", { hasText: "vendor/codec" });
    // Clean: no state word. The address shows with the password masked.
    await expect(lib.locator(".sm-state")).toHaveCount(0);
    await expect(lib.locator(".sm-dot")).toHaveAttribute("aria-label", "기록된 커밋 그대로인 하위 모듈");
    const tip = await lib.getAttribute("data-tip");
    expect(tip).toContain("https://user:•••@git.example.com/team/lib.git");
    expect(tip).not.toContain("secret");
    await expect(kit.locator(".sm-state")).toHaveText("초기화 안 됨");
    await expect(kit.locator(".sm-dot")).toHaveClass(/uninitialized/);
    await expect(codec.locator(".sm-state")).toHaveText("커밋 다름");
  });

  test("row menu depends on the state: uninitialized can only be initialized", async ({ page }) => {
    await open(page, "extras", { waitFor: "repo" });
    const sec = section(page, "하위 모듈");
    await sec.locator(".row-s", { hasText: "vendor/ui-kit" }).click();
    const m = menu(page);
    await expect(m.getByRole("menuitem", { name: /저장소로 열기/ })).toBeDisabled();
    await expect(m.getByRole("menuitem", { name: /^초기화/ })).toBeEnabled();
    await expect(m.getByRole("menuitem", { name: /^업데이트/ })).toBeDisabled();
    await expect(m.getByRole("menuitem", { name: /^동기화/ })).toBeEnabled();
    await page.keyboard.press("Escape");
    await sec.locator(".row-s", { hasText: "vendor/lib" }).click();
    await expect(menu(page).getByRole("menuitem", { name: /^초기화/ })).toBeDisabled();
    await expect(menu(page).getByRole("menuitem", { name: /^업데이트/ })).toBeEnabled();
  });

  test("keyboard: Enter on a row opens its menu", async ({ page }) => {
    await open(page, "extras", { waitFor: "repo" });
    await section(page, "하위 모듈").locator(".row-s", { hasText: "vendor/codec" }).focus();
    await page.keyboard.press("Enter");
    await expect(menu(page).getByRole("menuitem", { name: "경로 복사" })).toBeVisible();
  });

  test("update and sync run without an error dialog; the header button offers all submodules", async ({ page }) => {
    await open(page, "extras", { waitFor: "repo" });
    const sec = section(page, "하위 모듈");
    await sec.locator(".row-s", { hasText: "vendor/lib" }).click();
    await pick(page, /^업데이트/);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await sec.getByRole("button", { name: "하위 모듈 메뉴" }).click();
    await expect(menu(page).getByRole("menuitem", { name: /저장소로 열기/ })).toHaveCount(0);
    await pick(page, /^동기화/);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.locator(".toast.error")).toHaveCount(0);
  });

  test("open as repository goes to a new tab", async ({ page }) => {
    await open(page, "extras", { waitFor: "repo" });
    await expect(tabs(page)).toHaveCount(1);
    await section(page, "하위 모듈").locator(".row-s", { hasText: "vendor/lib" }).click();
    await pick(page, /저장소로 열기/);
    await expect(tabs(page)).toHaveCount(2);
  });

  test("a changed submodule shows as a tagged file row", async ({ page }) => {
    await open(page, "extras", { waitFor: "repo" });
    const f = fileRow(page, "codec");
    await expect(f.locator(".ftag")).toHaveText("하위 모듈");
    await expect(f.locator(".ftag")).toHaveAttribute("data-tip", "기록된 커밋과 다른 커밋에 있는 하위 모듈");
  });

  test("a repo without submodules has no such section", async ({ page }) => {
    await open(page, "main");
    await expect(side(page).locator(".sh", { hasText: "하위 모듈" })).toHaveCount(0);
  });
});

test.describe("LFS", () => {
  test("LFS files carry a tag and their diff is explained, not shown as pointer text", async ({ page }) => {
    await open(page, "extras", { waitFor: "repo" });
    const f = fileRow(page, "mockup.psd");
    await expect(f.locator(".ftag", { hasText: "LFS" })).toBeVisible();
    await f.click();
    await expect(view(page).locator(".diff-msg.lfs")).toContainText(/Git LFS 파일 .+에서 .+로 바뀜/);
  });

  test("lock your own file, then unlock it", async ({ page }) => {
    await open(page, "extras", { waitFor: "repo" });
    await fileRow(page, "mockup.psd").click({ button: "right" });
    await expect(menu(page).getByRole("menuitem", { name: "LFS 잠금 풀기" })).toHaveCount(0);
    await pick(page, "LFS 잠그기");
    await fileRow(page, "mockup.psd").click({ button: "right" });
    await expect(menu(page).getByRole("menuitem", { name: "LFS 잠그기" })).toHaveCount(0);
    await pick(page, "LFS 잠금 풀기");
    // The file has uncommitted changes, which git lfs unlocks only with --force: ask first.
    const d = dialog(page);
    await expect(d).toContainText("mockup.psd에 아직 커밋하지 않은 변경이 있습니다");
    await d.getByRole("button", { name: "풀기" }).click();
    await expect(d).toHaveCount(0);
    const unlock = await page.evaluate(() => (window as unknown as { __ratatoskMock: { requests: { type: string; force?: boolean }[] } }).__ratatoskMock.requests.filter((r) => r.type === "lfsUnlock"));
    expect(unlock).toEqual([expect.objectContaining({ path: "design/mockup.psd", force: true })]);
    await fileRow(page, "mockup.psd").click({ button: "right" });
    await expect(menu(page).getByRole("menuitem", { name: "LFS 잠그기" })).toBeVisible();
  });

  test("someone else's lock can only be force-released, with a danger item", async ({ page }) => {
    await open(page, "extras", { waitFor: "repo" });
    await fileRow(page, "other-people.psd").click({ button: "right" });
    const m = menu(page);
    await expect(m.getByRole("menuitem", { name: "LFS 잠그기" })).toHaveCount(0);
    await expect(m.getByRole("menuitem", { name: "LFS 잠금 풀기" })).toHaveCount(0);
    const force = m.getByRole("menuitem", { name: "mina의 잠금 강제로 풀기" });
    await expect(force).toBeVisible();
    await force.click();
    await fileRow(page, "other-people.psd").click({ button: "right" });
    await expect(menu(page).getByRole("menuitem", { name: "LFS 잠그기" })).toBeVisible();
  });

  test("no LFS server: the file menu has no lock items and nothing breaks", async ({ page }) => {
    await open(page, "extras", { waitFor: "repo", flags: ["nolfsserver"] });
    await fileRow(page, "mockup.psd").click({ button: "right" });
    await expect(menu(page).getByRole("menuitem", { name: "경로 복사" })).toBeVisible();
    await expect(menu(page).getByRole("menuitem", { name: /LFS/ })).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("a non-LFS file never gets lock items", async ({ page }) => {
    await open(page, "extras", { waitFor: "repo" });
    await fileRow(page, "canvas.ts").click({ button: "right" });
    await expect(menu(page).getByRole("menuitem", { name: "경로 복사" })).toBeVisible();
    await expect(menu(page).getByRole("menuitem", { name: /LFS/ })).toHaveCount(0);
  });
});

test.describe("worktrees", () => {
  test("section lists the main, the hotfix and the prunable one", async ({ page }) => {
    await open(page, "extras", { waitFor: "repo" });
    const sec = section(page, "작업 트리");
    await expect(sec.locator(".side-n")).toHaveText("3");
    const rows = sec.locator(".row-s");
    await expect(rows).toHaveCount(3);
    await expect(rows.nth(0)).toHaveAttribute("aria-selected", "true");
    await expect(rows.nth(0)).toContainText("ratatosk");
    await expect(rows.nth(0)).toContainText("feature/graph-canvas");
    await expect(rows.nth(1)).toContainText("ratatosk-hotfix");
    await expect(rows.nth(1)).toContainText("hotfix/1.2.1");
    await expect(rows.nth(2)).toHaveAttribute("data-tip", /폴더가 없어 정리할 수 있습니다/);
  });

  test("menu: the current/main one cannot be removed or opened", async ({ page }) => {
    await open(page, "extras", { waitFor: "repo" });
    const rows = section(page, "작업 트리").locator(".row-s");
    await rows.nth(0).click({ button: "right" });
    await expect(menu(page).getByRole("menuitem", { name: "새 탭에서 열기" })).toBeDisabled();
    await expect(menu(page).getByRole("menuitem", { name: /지우기/ })).toBeDisabled();
    await page.keyboard.press("Escape");
    await rows.nth(2).click({ button: "right" });
    await expect(menu(page).getByRole("menuitem", { name: "새 탭에서 열기" })).toBeDisabled();
  });

  test("double-click opens another worktree in a new tab", async ({ page }) => {
    await open(page, "extras", { waitFor: "repo" });
    await section(page, "작업 트리").locator(".row-s", { hasText: "ratatosk-hotfix" }).dblclick();
    await expect(tabs(page)).toHaveCount(2);
  });

  test("add: validates the branch name, then the new worktree shows up", async ({ page }) => {
    await open(page, "extras", { waitFor: "repo" });
    await section(page, "작업 트리").getByRole("button", { name: "작업 트리 추가" }).click();
    const d = dialog(page);
    await expect(d).toContainText("작업 트리 추가");
    await expect(d.getByLabel("폴더")).toHaveAttribute("placeholder", "../ratatosk-feature");
    await expect(d.getByRole("button", { name: "추가" })).toBeDisabled();
    await d.getByLabel("폴더").fill("../ratatosk-login");
    await d.getByLabel("브랜치", { exact: true }).fill("bad name~");
    await expect(d.locator(".field-hint.bad")).toBeVisible();
    await expect(d.getByRole("button", { name: "추가" })).toBeDisabled();
    await d.getByLabel("브랜치", { exact: true }).fill("feature/login");
    await expect(d.getByRole("checkbox", { name: "새 브랜치로 만들기" })).toBeChecked();
    await d.getByRole("button", { name: "추가" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    const sec = section(page, "작업 트리");
    await expect(sec.locator(".side-n")).toHaveText("4");
    await expect(sec.locator(".row-s", { hasText: "ratatosk-login" })).toContainText("feature/login");
  });

  test("remove: confirmation names the path and warns about changes", async ({ page }) => {
    await open(page, "extras", { waitFor: "repo" });
    const sec = section(page, "작업 트리");
    await sec.locator(".row-s", { hasText: "ratatosk-hotfix" }).click({ button: "right" });
    await pick(page, /지우기/);
    const d = dialog(page);
    await expect(d).toContainText("/home/dev/projects/ratatosk-hotfix");
    await expect(d.getByRole("checkbox", { name: "바뀐 파일이 있어도 지우기" })).not.toBeChecked();
    await d.getByRole("button", { name: "지우기" }).click();
    await expect(sec.locator(".row-s", { hasText: "ratatosk-hotfix" })).toHaveCount(0);
    await expect(sec.locator(".side-n")).toHaveText("2");
  });

  test("prune drops the worktree whose folder is gone; the section hides at one entry", async ({ page }) => {
    await open(page, "extras", { waitFor: "repo" });
    const sec = section(page, "작업 트리");
    await sec.getByRole("button", { name: /지워진 작업 트리 정리/ }).click();
    await expect(sec.locator(".row-s", { hasText: "ratatosk-gone" })).toHaveCount(0);
    await expect(sec.locator(".side-n")).toHaveText("2");
    // Remove the last extra one: only the main is left, and a lone worktree is not worth a section.
    await sec.locator(".row-s", { hasText: "ratatosk-hotfix" }).click({ button: "right" });
    await pick(page, /지우기/);
    await dialog(page).getByRole("button", { name: "지우기" }).click();
    await expect(side(page).locator(".sh", { hasText: "작업 트리" })).toHaveCount(0);
  });
});

test.describe("gitflow", () => {
  const flowMenu = async (page: Page) => {
    await side(page).getByRole("button", { name: "저장소 메뉴" }).click();
  };

  test("not set up: the repo menu offers init, the section is hidden", async ({ page }) => {
    await open(page, "extras", { waitFor: "repo" });
    await expect(side(page).locator(".sh", { hasText: "Gitflow" })).toHaveCount(0);
    await flowMenu(page);
    await expect(menu(page).getByRole("menuitem", { name: "Gitflow 초기화…" })).toBeEnabled();
    await expect(menu(page).getByRole("menuitem", { name: /기능 시작/ })).toHaveCount(0);
  });

  test("init: defaults, validation, then the section shows up and develop exists", async ({ page }) => {
    await open(page, "extras", { waitFor: "repo" });
    await flowMenu(page);
    await pick(page, "Gitflow 초기화…");
    const d = dialog(page);
    await expect(d.getByLabel("배포용 브랜치")).toHaveValue("main");
    await expect(d.getByLabel("개발 브랜치")).toHaveValue("develop");
    await expect(d.getByLabel("기능 브랜치 앞부분")).toHaveValue("feature/");
    await expect(d.getByLabel("릴리스 브랜치 앞부분")).toHaveValue("release/");
    await expect(d.getByLabel("핫픽스 브랜치 앞부분")).toHaveValue("hotfix/");
    await d.getByLabel("개발 브랜치").fill("dev elop");
    await expect(d.getByRole("button", { name: "초기화" })).toBeDisabled();
    await d.getByLabel("개발 브랜치").fill("develop");
    await d.getByRole("button", { name: "초기화" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    const sec = section(page, "Gitflow");
    await expect(sec).toBeVisible();
    // The big repo already has feature/* branches: they show up as work in progress.
    await expect(sec.locator(".grp")).toContainText("기능");
    await expect(sec.locator(".row-s.sub", { hasText: "search-21" })).toBeVisible();
    await expect(side(page).locator(".row-t", { hasText: /^develop$/ })).toBeVisible();
    await flowMenu(page);
    for (const k of ["기능", "릴리스", "핫픽스"]) await expect(menu(page).getByRole("menuitem", { name: `${k} 시작…` })).toBeEnabled();
    await expect(menu(page).getByRole("menuitem", { name: "Gitflow 설정 다시 하기…" })).toBeVisible();
  });

  test("start a feature, it is grouped, finish merges and deletes the branch", async ({ page }) => {
    await open(page, "extras", { waitFor: "repo" });
    await flowMenu(page);
    await pick(page, "Gitflow 초기화…");
    await dialog(page).getByRole("button", { name: "초기화" }).click();
    await expect(section(page, "Gitflow")).toBeVisible();
    await flowMenu(page);
    await pick(page, "기능 시작…");
    const d = dialog(page);
    await expect(d).toContainText("develop에서 feature/");
    await d.getByLabel("이름").fill("login-form");
    await d.getByRole("button", { name: "시작" }).click();
    const sec = section(page, "Gitflow");
    await expect(sec.locator(".grp").first()).toContainText("기능");
    const item = sec.locator(".row-s.sub", { hasText: "login-form" });
    await expect(item).toBeVisible();
    await expect(section(page, "로컬").locator(".row-s.on .row-t")).toHaveText("feature/login-form");
    await item.hover();
    await item.getByRole("button", { name: "마무리" }).click();
    const f = dialog(page);
    await expect(f).toContainText("feature/login-form을 develop에 Merge");
    await expect(f.getByRole("checkbox", { name: "마무리한 브랜치 지우기" })).toBeChecked();
    await f.getByRole("button", { name: "마무리" }).click();
    await expect(sec.locator(".row-s.sub", { hasText: "login-form" })).toHaveCount(0);
    await expect(sec.locator(".row-s.sub", { hasText: "search-21" })).toBeVisible();
    await expect(section(page, "로컬").locator(".row-s.on .row-t")).toHaveText("develop");
  });

  test("a release finishes with a tag message", async ({ page }) => {
    await open(page, "extras", { waitFor: "repo" });
    await flowMenu(page);
    await pick(page, "Gitflow 초기화…");
    await dialog(page).getByLabel("버전 태그 앞부분 (선택)").fill("v");
    await dialog(page).getByRole("button", { name: "초기화" }).click();
    await expect(section(page, "Gitflow")).toBeVisible();
    await flowMenu(page);
    await pick(page, "릴리스 시작…");
    await dialog(page).getByLabel("버전").fill("1.4.0");
    await dialog(page).getByRole("button", { name: "시작" }).click();
    const item = section(page, "Gitflow").locator(".row-s.sub", { hasText: "1.4.0" });
    await expect(item).toBeVisible();
    await item.hover();
    await item.getByRole("button", { name: "마무리" }).click();
    const f = dialog(page);
    await expect(f.getByLabel("태그 메시지")).toHaveValue("v1.4.0 릴리스");
    await expect(f).toContainText("main에 Merge하고 v1.4.0 태그를 붙인 뒤 develop에도 Merge");
    await f.getByRole("button", { name: "마무리" }).click();
    await expect(section(page, "Gitflow").locator(".row-s.sub", { hasText: "1.4.0" })).toHaveCount(0);
  });

  test("a start with an invalid name keeps the button disabled", async ({ page }) => {
    await open(page, "extras", { waitFor: "repo" });
    await flowMenu(page);
    await pick(page, "Gitflow 초기화…");
    await dialog(page).getByRole("button", { name: "초기화" }).click();
    await expect(section(page, "Gitflow")).toBeVisible();
    await flowMenu(page);
    await pick(page, "핫픽스 시작…");
    const d = dialog(page);
    await expect(d).toContainText("main에서 hotfix/");
    await d.getByLabel("버전").fill("..bad");
    await expect(d.getByRole("button", { name: "시작" })).toBeDisabled();
    await d.getByRole("button", { name: "취소" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });
});
