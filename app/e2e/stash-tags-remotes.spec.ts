// Stash (save / apply / pop / drop / clear / view), tags and remotes.
import type { Page } from "@playwright/test";
import { dialog, expect, menu, open, pick, rows, test, view } from "./fixtures";
import { chip, confirmBtn, ctx, errorDialog, openPlain, remoteRow, rowWithChip, side, stashItem, stashRows, tagRow, tb, toolbarStash } from "./gitops";

/** Requests the mock bridge has seen, oldest first (browser tests only). */
const requests = (page: Page, type: string) =>
  page.evaluate((t) => (window as unknown as { __ratatoskMock: { requests: { type: string }[] } }).__ratatoskMock.requests.filter((r) => r.type === t), type);
const wip = (page: Page) => view(page).locator(".grow.wip");
const stash = (page: Page, text: string | RegExp) => stashRows(page).filter({ hasText: text });
const stashAll = async (page: Page, message?: string) => {
  await toolbarStash(page);
  if (message) await dialog(page).getByPlaceholder("무엇을 치워 두는지").fill(message);
  await dialog(page).getByRole("button", { name: "모두 Stash" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
};

test.describe("stash: save", () => {
  test("all changes with a message: the work tree empties, the stash shows up in the sidebar", async ({ page }) => {
    await openPlain(page);
    await expect(stashRows(page)).toHaveCount(2);
    await toolbarStash(page);
    const d = dialog(page);
    await expect(d).toContainText("파일 7개");
    await expect(d.getByRole("button", { name: "모두 Stash" })).toBeEnabled();
    await d.getByPlaceholder("무엇을 치워 두는지").fill("시험 삼아 치우기");
    await d.getByRole("button", { name: "모두 Stash" }).click();
    await expect(stashRows(page)).toHaveCount(3);
    await expect(stashRows(page).first()).toContainText("feature/graph-canvas: 시험 삼아 치우기");
    await expect(wip(page)).toHaveCount(0);
    // Nothing left to stash: the toolbar's Stash entry says so.
    const off = await stashItem(page, "Stash");
    await expect(off).toBeDisabled();
    await expect(off).toHaveAttribute("data-tip", "치워 둘 변경이 없습니다");
    await page.keyboard.press("Escape");
    const [req] = (await requests(page, "stashSave")) as unknown as { message: string; includeUntracked: boolean; paths: unknown }[];
    expect(req).toMatchObject({ message: "시험 삼아 치우기", includeUntracked: true });
    expect(req.paths ?? null).toBeNull();
  });

  test("selected files only: the button counts them and the rest stays", async ({ page }) => {
    await openPlain(page);
    await toolbarStash(page);
    const d = dialog(page);
    await d.getByText("파일 7개").click(); // select none
    await expect(d.getByRole("button", { name: /Stash$/ }).last()).toBeDisabled();
    await d.getByText("src/graph/canvas.ts").click();
    await d.getByText("src/graph/lanes.ts").click();
    await expect(d.getByRole("button", { name: "파일 2개 Stash" })).toBeEnabled();
    await d.getByRole("button", { name: "파일 2개 Stash" }).click();
    await expect(stashRows(page)).toHaveCount(3);
    await expect(wip(page)).toContainText("파일 5개");
    const [req] = (await requests(page, "stashSave")) as unknown as { paths: string[] }[];
    expect([...req.paths].sort()).toEqual(["src/graph/canvas.ts", "src/graph/lanes.ts"]);
    await wip(page).click();
    await expect(view(page).getByRole("option").filter({ hasText: "canvas.ts" })).toHaveCount(0);
  });

  test("without 새 파일도 포함 the untracked files stay in the work tree", async ({ page }) => {
    await openPlain(page);
    await toolbarStash(page);
    await dialog(page).getByText("새 파일도 포함").click();
    await dialog(page).getByRole("button", { name: "모두 Stash" }).click();
    await expect(stashRows(page)).toHaveCount(3);
    // The two untracked files are what is left.
    await expect(wip(page)).toContainText("파일 2개");
    const [req] = (await requests(page, "stashSave")) as unknown as { includeUntracked: boolean }[];
    expect(req.includeUntracked).toBe(false);
  });

  test("with an empty message the stash gets git's default name", async ({ page }) => {
    await openPlain(page);
    await stashAll(page);
    await expect(stashRows(page).first()).toContainText("feature/graph-canvas: 작업 중");
  });

  test("the row menu on the work-in-progress row also stashes", async ({ page }) => {
    await openPlain(page);
    await ctx(page, wip(page), "Stash…");
    await expect(dialog(page)).toContainText("Stash");
    await dialog(page).getByRole("button", { name: "취소" }).click();
    await expect(stashRows(page)).toHaveCount(2);
  });
});

test.describe("stash: apply, pop, drop, clear", () => {
  test("applying onto files that changed asks you to resolve: error with the stash kept", async ({ page }) => {
    await openPlain(page);
    const row = stash(page, "실험용 레인 간격");
    await row.hover();
    await row.getByRole("button", { name: "적용하고 Stash는 남기기" }).click();
    const e = page.getByRole("dialog").last();
    await expect(e).toContainText("Stash를 적용하다 충돌이 났습니다");
    await expect(e).toContainText("충돌 파일을 고친 뒤 스테이징하세요.");
    await e.getByRole("button", { name: "자세히" }).click();
    await expect(e).toContainText("would be overwritten");
    await e.getByRole("button", { name: "확인" }).click();
    await expect(stashRows(page)).toHaveCount(2);
  });

  test("pop after clearing the work tree restores the files and removes the stash", async ({ page }) => {
    await openPlain(page);
    await stashAll(page, "all of it");
    await expect(stashRows(page)).toHaveCount(3);
    const row = stash(page, "all of it");
    await row.hover();
    await row.getByRole("button", { name: "Pop: 적용하고 지우기" }).click();
    await expect(stashRows(page)).toHaveCount(2);
    await expect(wip(page)).toContainText("파일 7개");
    await expect(await stashItem(page, "Stash")).toBeEnabled();
  });

  test("apply keeps the stash and brings the files back", async ({ page }) => {
    await openPlain(page);
    await stashAll(page, "keep me");
    const row = stash(page, "keep me");
    await row.hover();
    await row.getByRole("button", { name: "적용하고 Stash는 남기기" }).click();
    await expect(wip(page)).toContainText("파일 7개");
    await expect(stashRows(page)).toHaveCount(3);
  });

  test("row context menu: view, apply, pop and drop entries; the toolbar Pop takes the newest", async ({ page }) => {
    await openPlain(page);
    await stashAll(page, "newest one");
    await stash(page, "newest one").click({ button: "right" });
    for (const name of ["내용 보기", "적용하고 Stash는 남기기", "Pop: 적용하고 지우기", "지우기…"]) await expect(menu(page).getByRole("menuitem", { name })).toBeVisible();
    await page.keyboard.press("Escape");
    await toolbarStash(page, "Pop");
    await expect(stashRows(page)).toHaveCount(2);
    await expect(wip(page)).toContainText("파일 7개");
  });

  test("drop asks first (danger), cancel keeps it, confirm removes it", async ({ page }) => {
    await openPlain(page);
    const row = stash(page, "작업 중");
    await row.hover();
    await row.getByRole("button", { name: "지우기", exact: true }).click();
    const d = dialog(page);
    await expect(d).toContainText("Stash 지우기");
    await expect(d).toContainText("되돌릴 수 없습니다.");
    await expect(d.getByRole("button", { name: "취소" })).toBeFocused();
    await d.getByRole("button", { name: "취소" }).click();
    await expect(stashRows(page)).toHaveCount(2);
    await stash(page, "작업 중").click({ button: "right" });
    await pick(page, "지우기…");
    await confirmBtn(page, "지우기").click();
    await expect(stashRows(page)).toHaveCount(1);
    await expect(stash(page, "작업 중")).toHaveCount(0);
    // With one stash left the 모두 지우기 button goes away.
    await expect(side(page).getByRole("button", { name: "Stash 모두 지우기" })).toHaveCount(0);
  });

  test("clear all stashes", async ({ page }) => {
    await openPlain(page);
    await side(page).getByRole("button", { name: "Stash 모두 지우기" }).click();
    await expect(dialog(page)).toContainText("Stash 2개를 모두 지웁니다. 되돌릴 수 없습니다.");
    await confirmBtn(page, "모두 지우기").click();
    await expect(stashRows(page)).toHaveCount(0);
    await expect(side(page).getByText("없음", { exact: true })).toBeVisible();
    const pop = await stashItem(page, "Pop");
    await expect(pop).toBeDisabled();
    await expect(pop).toHaveAttribute("data-tip", "Stash가 없습니다");
  });

  test("a stash list that moved on the server is refused instead of applying the wrong one", async ({ page }) => {
    await openPlain(page);
    await stashAll(page, "mine");
    // Wait for the app to know the list before the server's list moves behind its back.
    await expect(stashRows(page)).toHaveCount(3);
    await expect(wip(page)).toHaveCount(0);
    await expect(page.locator(".toast.progress")).toHaveCount(0);
    await page.waitForTimeout(500); // the save's own watcher events have all been handled
    await page.evaluate(() => (window as unknown as { __ratatoskMock: { pushStashQuietly: () => void } }).__ratatoskMock.pushStashQuietly());
    const row = stash(page, "mine");
    await row.hover();
    await row.getByRole("button", { name: "Pop: 적용하고 지우기" }).click();
    await expect(page.locator(".toast", { hasText: "Stash 목록이 바뀌었습니다. 다시 고르세요." })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(wip(page)).toHaveCount(0);
  });
});

test.describe("stash: contents", () => {
  test("stashview preset: the right panel shows the stash, its files and the commit it was made on", async ({ page }) => {
    await open(page, "stashview");
    const panel = view(page).locator(".panel-body");
    await expect(panel.locator(".ci-title")).toHaveText("main · 실험용 레인 간격");
    await expect(view(page).getByRole("tab", { name: "Stash" })).toHaveAttribute("aria-selected", "true");
    const files = panel.getByRole("listbox", { name: "바뀐 파일" }).getByRole("option");
    await expect(files).toHaveCount(1);
    await expect(files.first()).toContainText("lanes.ts");
    await expect(panel.locator(".sha-link")).toBeVisible();
    // The sidebar row is the one being viewed.
    await expect(stash(page, "실험용 레인 간격")).toBeVisible();
  });

  test("a stash that included untracked files lists them as added", async ({ page }) => {
    await openPlain(page);
    await stashAll(page, "with new files");
    await stash(page, "with new files").click();
    const files = view(page).locator(".panel-body").getByRole("listbox", { name: "바뀐 파일" }).getByRole("option");
    await expect(files).toHaveCount(7);
    await expect(files.filter({ hasText: "virtual-scroll.ts" }).locator(".badge")).toHaveAttribute("aria-label", "추가");
    await expect(files.filter({ hasText: "svg-renderer.ts" }).locator(".badge")).toHaveAttribute("aria-label", "삭제");
  });

  test("the stash view applies, pops and drops; a stash that is gone leaves the view", async ({ page }) => {
    await open(page, "stashview");
    const panel = view(page).locator(".panel-body").filter({ has: page.locator(".ci-acts") });
    await expect(panel.getByRole("button", { name: "적용" })).toBeEnabled();
    await panel.getByRole("button", { name: "지우기" }).click();
    await confirmBtn(page, "지우기").click();
    await expect(stashRows(page)).toHaveCount(1);
    await expect(view(page).locator(".ci-acts")).toHaveCount(0);
    await expect(view(page).getByRole("tab", { name: "작업 중인 변경" })).toHaveAttribute("aria-selected", "true");

    await stashRows(page).first().click();
    await view(page).locator(".ci-acts").getByRole("button", { name: "Pop" }).click();
    await expect(view(page).locator(".ci-acts")).toHaveCount(0);
    expect(await requests(page, "stashDrop")).toHaveLength(1);
    expect(await requests(page, "stashPop")).toHaveLength(1);
  });

  test("view from the row menu", async ({ page }) => {
    await openPlain(page);
    await stash(page, "작업 중").click({ button: "right" });
    await pick(page, "내용 보기");
    await expect(view(page).locator(".panel-body .ci-title")).toContainText("작업 중");
  });
});

test.describe("tags", () => {
  test("create a lightweight tag on a commit: sidebar and graph chip, no message sent", async ({ page }) => {
    await openPlain(page);
    const target = rows(page).nth(5);
    await ctx(page, target, "여기에 태그 붙이기…");
    const d = dialog(page);
    await expect(d).toContainText("태그 만들기");
    await expect(d).toContainText(/커밋 [0-9a-f]{7}에 태그를 붙입니다. 메시지를 적으면 주석 태그가 됩니다./);
    await expect(d.getByRole("button", { name: "만들기" })).toBeDisabled();
    await d.getByRole("textbox").first().fill("bad name");
    await expect(d).toContainText("쓸 수 없는 이름입니다");
    await d.getByRole("textbox").first().fill("v1.0.0");
    await d.getByRole("button", { name: "만들기" }).click();
    await expect(tagRow(page, "v1.0.0")).toBeVisible();
    await expect(tagRow(page, "v1.0.0")).toBeVisible();
    await expect(target.locator(".ref", { hasText: "v1.0.0" })).toBeVisible();
    const [req] = (await requests(page, "createTag")) as unknown as { name: string; message: string | null }[];
    expect(req).toMatchObject({ name: "v1.0.0", message: null });
    await expect(tb(page, "태그 만들기 되돌리기: v1.0.0")).toBeVisible();
  });

  test("an annotated tag sends its message; 만들고 바로 Push pushes it too", async ({ page }) => {
    await openPlain(page);
    await ctx(page, rows(page).nth(5), "여기에 태그 붙이기…");
    await dialog(page).getByRole("textbox").first().fill("v1.1.0");
    await dialog(page).getByRole("textbox").nth(1).fill("릴리스 1.1.0");
    await dialog(page).getByText("만들고 바로 Push").click();
    await dialog(page).getByRole("button", { name: "만들기" }).click();
    await expect(tagRow(page, "v1.1.0")).toBeVisible();
    const [req] = (await requests(page, "createTag")) as unknown as { message: string | null }[];
    expect(req.message).toBe("릴리스 1.1.0");
    await expect.poll(async () => (await requests(page, "pushTag")).length).toBe(1);
    expect(((await requests(page, "pushTag")) as unknown as { name: string; delete?: boolean }[])[0]).toMatchObject({ name: "v1.1.0" });
  });

  test("a duplicate name shows git's error", async ({ page }) => {
    await openPlain(page);
    await ctx(page, rows(page).nth(5), "여기에 태그 붙이기…");
    await dialog(page).getByRole("textbox").first().fill("v0.0.8");
    await dialog(page).getByRole("button", { name: "만들기" }).click();
    await expect(errorDialog(page)).toContainText("태그를 만들지 못했습니다");
    await errorDialog(page).getByRole("button", { name: "자세히" }).click();
    await expect(errorDialog(page)).toContainText("tag 'v0.0.8' already exists");
  });

  test("the command palette tags HEAD", async ({ page }) => {
    await openPlain(page);
    await page.keyboard.press("Control+p");
    await page.getByPlaceholder(/명령/).fill("HEAD에 태그");
    await page.keyboard.press("Enter");
    await dialog(page).getByRole("textbox").first().fill("v2.0.0");
    await dialog(page).getByRole("button", { name: "만들기" }).click();
    await expect(tagRow(page, "v2.0.0")).toBeVisible();
  });

  test("push a tag from the sidebar menu", async ({ page }) => {
    await openPlain(page);
    await ctx(page, tagRow(page, "v0.0.8"), "Push");
    await expect.poll(async () => (await requests(page, "pushTag")).length).toBe(1);
    expect(((await requests(page, "pushTag")) as unknown as { name: string }[])[0].name).toBe("v0.0.8");
  });

  test("delete a local tag: the confirm warns that a pushed tag stays on the remote", async ({ page }) => {
    await openPlain(page);
    await ctx(page, tagRow(page, "v0.0.8"), "지우기…");
    await expect(dialog(page)).toContainText("v0.0.8 태그를 이 저장소에서 지웁니다.");
    await expect(dialog(page)).toContainText("이미 Push한 태그라면 원격에는 남습니다.");
    await confirmBtn(page, "지우기").click();
    await expect(tagRow(page, "v0.0.8")).toHaveCount(0);
    await expect(tb(page, "태그 삭제 되돌리기: v0.0.8")).toBeVisible();
    // Undo puts it back.
    await tb(page, "태그 삭제 되돌리기: v0.0.8").click();
    await expect(tagRow(page, "v0.0.8")).toBeVisible();
  });

  test("delete a tag on the remote", async ({ page }) => {
    await openPlain(page);
    await ctx(page, tagRow(page, "v0.0.7"), "원격에서 지우기…");
    await expect(dialog(page)).toContainText("v0.0.7 태그를 원격에서 지웁니다. 다른 사람이 받은 태그는 남습니다.");
    await confirmBtn(page, "지우기").click();
    await expect.poll(async () => (await requests(page, "pushTag")).length).toBe(1);
    expect(((await requests(page, "pushTag")) as unknown as { name: string; delete?: boolean }[])[0]).toMatchObject({ name: "v0.0.7", delete: true });
    // The local tag is untouched.
    await expect(tagRow(page, "v0.0.7")).toBeVisible();
  });

  test("the sidebar shows eight tags and folds the rest", async ({ page }) => {
    await openPlain(page);
    await expect(side(page).locator(".row-s.dim[role=treeitem]").filter({ hasNot: page.locator(".stash") })).not.toHaveCount(0);
    const more = side(page).getByRole("button", { name: "1개 더 보기" });
    await more.click();
    await expect(tagRow(page, "v0.0.0")).toBeVisible();
    await side(page).getByRole("button", { name: "접기" }).click();
    await expect(tagRow(page, "v0.0.0")).toHaveCount(0);
  });
});

test.describe("remotes", () => {
  const remote = (page: Page, name: string) => side(page).getByRole("button", { name: new RegExp(`^${name}\\b`) });

  test("add: validated name and address, the empty remote shows up in the sidebar", async ({ page }) => {
    await openPlain(page);
    await side(page).getByRole("button", { name: "원격 추가", exact: true }).click();
    const d = dialog(page);
    await expect(d).toContainText("원격 추가");
    const add = d.getByRole("button", { name: "추가" });
    await expect(add).toBeDisabled();
    await d.getByLabel("이름").fill("up stream");
    await expect(d).toContainText("쓸 수 없는 이름입니다");
    await d.getByLabel("이름").fill("upstream");
    await d.getByLabel("주소").fill("git@git.example.com:other/ratatosk.git");
    await add.click();
    await expect(remote(page, "upstream")).toBeVisible();
    await expect(remote(page, "upstream")).toContainText("0");
    await expect(remote(page, "upstream")).toHaveAttribute("data-tip", "git@git.example.com:other/ratatosk.git");
    // Fetch menu now offers it.
    await tb(page, "Fetch 옵션").click();
    await expect(menu(page).getByRole("menuitem", { name: "upstream만 Fetch" })).toBeVisible();
  });

  test("adding an existing name shows git's error", async ({ page }) => {
    await openPlain(page);
    await side(page).getByRole("button", { name: "원격 추가", exact: true }).click();
    await dialog(page).getByLabel("이름").fill("origin");
    await dialog(page).getByLabel("주소").fill("git@git.example.com:x/y.git");
    await dialog(page).getByRole("button", { name: "추가" }).click();
    await expect(errorDialog(page)).toContainText("원격을 추가하지 못했습니다");
    await errorDialog(page).getByRole("button", { name: "자세히" }).click();
    await expect(errorDialog(page)).toContainText("remote origin already exists");
  });

  test("the repository menu has 원격 추가…, too", async ({ page }) => {
    await openPlain(page);
    await side(page).getByRole("button", { name: "저장소 메뉴" }).click();
    await pick(page, "원격 추가…");
    await expect(dialog(page)).toContainText("원격 추가");
  });

  test("rename: the group and its branches follow, and so do the graph chips", async ({ page }) => {
    await openPlain(page);
    await remote(page, "origin").click({ button: "right" });
    await pick(page, "이름 바꾸기…");
    await expect(dialog(page)).toContainText("원격 이름 바꾸기");
    await dialog(page).getByLabel("새 이름").fill("upstream");
    await dialog(page).getByRole("button", { name: "바꾸기" }).click();
    await expect(remote(page, "upstream")).toBeVisible();
    await expect(remote(page, "origin")).toHaveCount(0);
    await expect(remoteRow(page, "main")).toBeVisible();
    await expect(chip(page, "upstream/main")).toBeVisible();
    await expect(chip(page, "origin/main")).toHaveCount(0);
  });

  test("set URL: the tooltip shows the new address; secrets in the address are masked", async ({ page }) => {
    await openPlain(page);
    await remote(page, "origin").click({ button: "right" });
    await pick(page, "주소 바꾸기…");
    await expect(dialog(page)).toContainText("원격 주소 바꾸기");
    await expect(dialog(page).getByLabel("주소")).toHaveValue("git@git.example.com:team/ratatosk.git");
    await dialog(page).getByLabel("주소").fill("https://bot:s3cr3t@git.example.com/team/ratatosk.git");
    await dialog(page).getByRole("button", { name: "바꾸기" }).click();
    await expect(remote(page, "origin")).toHaveAttribute("data-tip", "https://bot:•••@git.example.com/team/ratatosk.git");
    expect(await remote(page, "origin").getAttribute("data-tip")).not.toContain("s3cr3t");
    // Editing it again starts empty (the saved address has a secret) and shows the masked one as a hint.
    await remote(page, "origin").click({ button: "right" });
    await pick(page, "주소 바꾸기…");
    await expect(dialog(page).getByLabel("주소")).toHaveValue("");
    await expect(dialog(page).getByLabel("주소")).toHaveAttribute("placeholder", "https://bot:•••@git.example.com/team/ratatosk.git");
  });

  test("fetch one remote from its menu", async ({ page }) => {
    await openPlain(page);
    await remote(page, "origin").click({ button: "right" });
    await pick(page, "이 원격 Fetch");
    await expect(rowWithChip(page, "origin/main").locator(".c-msg")).toHaveText("Bump serde to 1.0.215");
    const [req] = (await requests(page, "fetch")) as unknown as { remote: string | null }[];
    expect(req.remote).toBe("origin");
  });

  test("remove: confirm, then the remote and its branches vanish; tracking is dropped", async ({ page }) => {
    await openPlain(page);
    await expect(side(page).locator(".row-s.sub")).toHaveCount(4);
    await remote(page, "origin").click({ button: "right" });
    await pick(page, "지우기…");
    await expect(dialog(page)).toContainText("origin 원격과 그 원격 브랜치 정보를 이 저장소에서");
    await confirmBtn(page, "지우기").click();
    await expect(remote(page, "origin")).toHaveCount(0);
    await expect(side(page).getByText("원격 없음")).toBeVisible();
    await expect(chip(page, "origin/main")).toHaveCount(0);
    // Without a remote nothing can be pushed or pulled.
    await expect(tb(page, "원격이 없습니다").first()).toBeDisabled();
  });

  test("a group can be collapsed", async ({ page }) => {
    await openPlain(page);
    await remote(page, "origin").click();
    await expect(side(page).locator(".row-s.sub")).toHaveCount(0);
    await remote(page, "origin").click();
    await expect(side(page).locator(".row-s.sub")).toHaveCount(4);
  });
});
