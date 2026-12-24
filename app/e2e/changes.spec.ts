import type { Locator, Page } from "@playwright/test";
import { dialog, expect, menu, mock, open, pick, test, view } from "./fixtures";

// Work-tree list of the `main` demo repo (feature/graph-canvas):
//   unstaged: lanes.ts (2 hunks, a 3rd is staged), canvas.ts, svg-renderer.ts (D), logo.png (binary),
//             huge-log.json (truncated), ConnectionTimeoutSettingsPanel.tsx (U)
//   staged:   lanes.ts, virtual-scroll.ts (A)

const unstagedList = (page: Page) => view(page).getByRole("listbox", { name: "스테이징 안 됨" });
const stagedList = (page: Page) => view(page).getByRole("listbox", { name: "스테이징됨" });
const file = (list: Locator, name: string) => list.getByRole("option").filter({ has: list.page().locator(".n", { hasText: new RegExp(`^${name.replace(/\./g, "\\.")}$`) }) });
/** The picked file's diff, over the graph pane. */
const diff = (page: Page) => view(page).locator(".diff-pane");
const hunks = (page: Page) => diff(page).locator(".hunk");
const blockHead = (page: Page, which: "unstaged" | "staged") => view(page).locator(".blk .bh").nth(which === "unstaged" ? 0 : 1);

/** Requests the app sent to the mock server (oldest first). */
async function sent(page: Page, type: string): Promise<Record<string, unknown>[]> {
  return page.evaluate((t) => (window as unknown as { __ratatoskMock: { requests: Record<string, unknown>[] } }).__ratatoskMock.requests.filter((r) => r.type === t), type);
}

async function select(page: Page, list: Locator, name: string) {
  await file(list, name).click();
  await expect(diff(page).locator(".dov-path")).toContainText(name);
}

/** Line tests click lines in the inline (one column) view, where they read top to bottom. */
const INLINE = { storage: { "ratatosk.diffMode": '"inline"' } };

test.describe("staging files", () => {
  test("hover buttons stage and unstage one file", async ({ page }) => {
    await open(page, "main");
    const un = unstagedList(page);
    const st = stagedList(page);
    await expect(blockHead(page, "unstaged")).toContainText("스테이징 안 됨 6");
    await expect(blockHead(page, "staged")).toContainText("스테이징됨 2");
    await expect(view(page).locator(".phead")).toContainText("파일 7개");

    const canvas = file(un, "canvas.ts");
    await canvas.hover();
    await canvas.getByRole("button", { name: "스테이징", exact: true }).click();
    await expect(file(un, "canvas.ts")).toHaveCount(0);
    await expect(file(st, "canvas.ts")).toHaveCount(1);
    await expect(blockHead(page, "unstaged")).toContainText("스테이징 안 됨 5");
    await expect(blockHead(page, "staged")).toContainText("스테이징됨 3");
    expect(await sent(page, "stage")).toEqual([expect.objectContaining({ paths: ["src/graph/canvas.ts"] })]);

    const back = file(st, "canvas.ts");
    await back.hover();
    await back.getByRole("button", { name: "빼기" }).click();
    await expect(file(un, "canvas.ts")).toHaveCount(1);
    await expect(file(st, "canvas.ts")).toHaveCount(0);
    await expect(blockHead(page, "staged")).toContainText("스테이징됨 2");
    expect(await sent(page, "unstage")).toHaveLength(1);
  });

  test("double click stages and unstages", async ({ page }) => {
    await open(page, "main");
    const un = unstagedList(page);
    const st = stagedList(page);
    await file(un, "svg-renderer.ts").dblclick();
    await expect(file(st, "svg-renderer.ts")).toHaveCount(1);
    await expect(file(un, "svg-renderer.ts")).toHaveCount(0);
    await file(st, "svg-renderer.ts").dblclick();
    await expect(file(un, "svg-renderer.ts")).toHaveCount(1);
    await expect(file(st, "svg-renderer.ts")).toHaveCount(0);
  });

  test("모두 스테이징 and 모두 빼기 move every file", async ({ page }) => {
    await open(page, "main");
    await blockHead(page, "unstaged").getByRole("button", { name: "모두 스테이징" }).click();
    await expect(blockHead(page, "unstaged")).toContainText("스테이징 안 됨 0");
    await expect(unstagedList(page).getByRole("option")).toHaveCount(0);
    await expect(view(page).locator(".blk-empty").first()).toHaveText("없음");
    // lanes.ts already was staged in part, so it stays one row: 6 + 2 - 1.
    await expect(blockHead(page, "staged")).toContainText("스테이징됨 7");
    await expect(blockHead(page, "unstaged").getByRole("button", { name: "모두 스테이징" })).toHaveCount(0);

    await blockHead(page, "staged").getByRole("button", { name: "모두 빼기" }).click();
    await expect(blockHead(page, "staged")).toContainText("스테이징됨 0");
    await expect(blockHead(page, "unstaged")).toContainText("스테이징 안 됨 7");
    await expect(view(page).locator(".blk-empty").last()).toHaveText("위에서 파일을 골라 스테이징하세요.");
  });

  test("context menu offers stage, discard and the file tools", async ({ page }) => {
    await open(page, "main");
    await file(unstagedList(page), "canvas.ts").click({ button: "right" });
    const items = menu(page).getByRole("menuitem");
    await expect(items.filter({ hasText: /^스테이징$/ })).toHaveCount(1);
    await expect(items.filter({ hasText: "변경 버리기" })).toHaveCount(1);
    // A click on the row already opens its diff over the graph: no separate 크게 보기.
    await expect(items.filter({ hasText: "크게 보기" })).toHaveCount(0);
    await expect(items.filter({ hasText: "파일 기록" })).toHaveCount(1);
    // Not an untracked file: no ignore entries.
    await expect(items.filter({ hasText: "무시" })).toHaveCount(0);
    await pick(page, /^스테이징$/);
    await expect(file(stagedList(page), "canvas.ts")).toHaveCount(1);
    await file(stagedList(page), "canvas.ts").click({ button: "right" });
    await expect(menu(page).getByRole("menuitem", { name: "빼기" })).toBeVisible();
    await expect(menu(page).getByRole("menuitem", { name: "변경 버리기" })).toHaveCount(0);
  });

  test("겹침 tag marks files changed on other branches", async ({ page }) => {
    await open(page, "main");
    const tag = file(unstagedList(page), "canvas.ts").locator(".ov-tag");
    await expect(tag).toHaveText("겹침");
    await expect(tag).toHaveAttribute("data-tip", /다른 원격 브랜치에서도 바꾼 파일입니다: origin\/main/);
    await expect(file(unstagedList(page), "svg-renderer.ts").locator(".ov-tag")).toHaveCount(0);
  });

  test("renamed file shows old → new name and unstages", async ({ page }) => {
    await open(page, "main", { flags: ["rename"] });
    const st = stagedList(page);
    const renamed = file(st, "draw.ts");
    await expect(renamed.locator(".fp")).toContainText("render.ts →");
    await expect(renamed.getByLabel("이름 바뀜")).toHaveCount(1);
    await renamed.click();
    await expect(diff(page).locator(".dov-path")).toHaveText("src/graph/render.ts → src/graph/draw.ts");
    await renamed.hover();
    await renamed.getByRole("button", { name: "빼기" }).click();
    await expect(file(st, "draw.ts")).toHaveCount(0);
    await expect(file(unstagedList(page), "draw.ts").locator(".fp")).toContainText("render.ts →");
  });

  test("live server change toast, flash and refreshed list", async ({ page }) => {
    // A single-tab preset: the mock fires the change on the newest session.
    await open(page, "lines");
    const before = await unstagedList(page).getByRole("option").count();
    await mock(page, "fireChange");
    const toast = page.locator(".toast.live");
    await expect(toast).toContainText("서버에서 바뀜 · ");
    await expect(toast).toContainText("방금");
    // The changed file appears (or its row changes): the list is refreshed from the server.
    await expect.poll(() => page.evaluate(() => (window as unknown as { __ratatoskMock: { requests: { type: string }[] } }).__ratatoskMock.requests.filter((r) => r.type === "status").length)).toBeGreaterThan(1);
    const after = await unstagedList(page).getByRole("option").count();
    expect(after).toBeGreaterThanOrEqual(before);
    await expect(view(page).locator(".f.flash, .f.flash2").first()).toBeVisible();
  });
});

test.describe("hunks and lines", () => {
  test("stage and unstage one hunk", async ({ page }) => {
    await open(page, "main");
    const un = unstagedList(page);
    const st = stagedList(page);
    await select(page, un, "lanes.ts");
    await expect(file(un, "lanes.ts")).toHaveClass(/cur/);
    await expect(hunks(page)).toHaveCount(2);
    const stagedBefore = await file(st, "lanes.ts").locator(".pm").innerText();

    await hunks(page).first().getByRole("button", { name: "스테이징", exact: true }).click();
    await expect(hunks(page)).toHaveCount(1);
    await expect.poll(async () => file(st, "lanes.ts").locator(".pm").innerText()).not.toBe(stagedBefore);
    expect(await sent(page, "stageHunk")).toEqual([expect.objectContaining({ path: "src/graph/lanes.ts", hunk: 0, reverse: false })]);

    // The staged side: pick the staged row and take one hunk back.
    await file(st, "lanes.ts").click();
    await expect(hunks(page)).toHaveCount(2);
    await hunks(page).first().getByRole("button", { name: "빼기" }).click();
    await expect(hunks(page)).toHaveCount(1);
    expect(await sent(page, "stageHunk")).toHaveLength(2);
    expect((await sent(page, "stageHunk"))[1]).toMatchObject({ reverse: true });
  });

  test("selecting lines stages only those lines", async ({ page }) => {
    await open(page, "main", INLINE);
    await select(page, unstagedList(page), "lanes.ts");
    const st = stagedList(page);
    const lines = diff(page).locator(".dl.pickable");
    await expect(lines.first()).toHaveAttribute("aria-checked", "false");
    await lines.first().click();
    await expect(lines.first()).toHaveAttribute("aria-checked", "true");
    await expect(hunks(page).first().locator(".hunk-title")).toHaveText("줄 1개 선택함");
    // Only the selected hunk shows line actions.
    await expect(hunks(page).first().getByRole("button", { name: "선택한 줄 스테이징" })).toBeVisible();
    await expect(hunks(page).first().getByRole("button", { name: "선택한 줄 버리기" })).toBeVisible();
    await expect(hunks(page).nth(1).getByRole("button", { name: "스테이징", exact: true })).toBeVisible();

    // Shift-click extends the range inside the hunk.
    await lines.nth(1).click({ modifiers: ["Shift"] });
    await expect(hunks(page).first().locator(".hunk-title")).toHaveText("줄 2개 선택함");
    await lines.nth(1).click();
    await expect(hunks(page).first().locator(".hunk-title")).toHaveText("줄 1개 선택함");

    // 선택 해제 clears.
    await hunks(page).first().getByRole("button", { name: "선택 해제" }).click();
    await expect(hunks(page).first().locator(".hunk-title")).toContainText(/-\d+(,\d+)? \+\d+/);

    const rowBefore = await file(st, "lanes.ts").locator(".pm").innerText();
    await lines.first().click();
    await hunks(page).first().getByRole("button", { name: "선택한 줄 스테이징" }).click();
    await expect.poll(async () => file(st, "lanes.ts").locator(".pm").innerText()).not.toBe(rowBefore);
    const req = (await sent(page, "stageLines"))[0];
    expect(req).toMatchObject({ path: "src/graph/lanes.ts", hunk: 0, reverse: false });
    expect(req.lines).toHaveLength(1);
    // The rest of the hunk is still unstaged: two hunks remain.
    await expect(hunks(page)).toHaveCount(2);
  });

  test("selecting every changed line of a hunk stages the whole hunk", async ({ page }) => {
    await open(page, "main", INLINE);
    await select(page, unstagedList(page), "lanes.ts");
    const lines = diff(page).locator(".hunk").first().locator(".dl.pickable");
    const n = await lines.count();
    for (let i = 0; i < n; i++) await lines.nth(i).click();
    await hunks(page).first().getByRole("button", { name: "선택한 줄 스테이징" }).click();
    await expect(hunks(page)).toHaveCount(1);
    expect(await sent(page, "stageHunk")).toHaveLength(1);
    expect(await sent(page, "stageLines")).toHaveLength(0);
  });

  test("unstage chosen lines from the staged side", async ({ page }) => {
    await open(page, "main", { flags: ["rename"], ...INLINE });
    await select(page, stagedList(page), "virtual-scroll.ts");
    const lines = diff(page).locator(".dl.pickable");
    await lines.first().click();
    await expect(hunks(page).first().getByRole("button", { name: "선택한 줄 빼기" })).toBeVisible();
    // Staged lines cannot be discarded from here.
    await expect(hunks(page).first().getByRole("button", { name: "선택한 줄 버리기" })).toHaveCount(0);
    await hunks(page).first().getByRole("button", { name: "선택한 줄 빼기" }).click();
    await expect.poll(async () => (await sent(page, "stageLines")).length).toBe(1);
    expect((await sent(page, "stageLines"))[0]).toMatchObject({ reverse: true, path: "src/graph/virtual-scroll.ts" });
    // The file is now in both lists.
    await expect(file(unstagedList(page), "virtual-scroll.ts")).toHaveCount(1);
  });
});

test.describe("discarding", () => {
  test("discard preset opens the confirm for the first file; cancel keeps it", async ({ page }) => {
    await open(page, "discard");
    const d = dialog(page);
    await expect(d).toContainText("변경 버리기");
    await expect(d).toContainText("lanes.ts의 스테이징 안 된 변경을 버립니다");
    await expect(d.getByRole("button", { name: "버리기" })).toBeVisible();
    await d.getByRole("button", { name: "취소" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(file(unstagedList(page), "lanes.ts")).toHaveCount(1);
    expect(await sent(page, "discard")).toHaveLength(0);
  });

  test("discarding a file removes only its unstaged part", async ({ page }) => {
    await open(page, "discard");
    await dialog(page).getByRole("button", { name: "버리기" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    // lanes.ts also has a staged hunk, which a discard leaves alone.
    await expect(file(unstagedList(page), "lanes.ts")).toHaveCount(0);
    await expect(file(stagedList(page), "lanes.ts")).toHaveCount(1);
    expect(await sent(page, "discard")).toEqual([expect.objectContaining({ paths: ["src/graph/lanes.ts"] })]);
  });

  test("discard button on a new file says it will be deleted; confirm removes it", async ({ page }) => {
    await open(page, "main");
    const row = file(unstagedList(page), "ConnectionTimeoutSettingsPanel.tsx");
    await row.hover();
    await row.getByRole("button", { name: "변경 버리기" }).click();
    await expect(dialog(page)).toContainText("새 파일이면 지워집니다");
    await dialog(page).getByRole("button", { name: "버리기" }).click();
    await expect(row).toHaveCount(0);
    await expect(view(page).locator(".phead")).toContainText("파일 6개");
  });

  test("discard one hunk asks first, then drops it", async ({ page }) => {
    await open(page, "main");
    await select(page, unstagedList(page), "lanes.ts");
    await expect(hunks(page)).toHaveCount(2);
    await hunks(page).first().getByRole("button", { name: "이 부분 버리기" }).click();
    await expect(dialog(page)).toContainText("이 부분 버리기");
    await dialog(page).getByRole("button", { name: "취소" }).click();
    await expect(hunks(page)).toHaveCount(2);
    expect(await sent(page, "discardHunk")).toHaveLength(0);

    await hunks(page).first().getByRole("button", { name: "이 부분 버리기" }).click();
    await dialog(page).getByRole("button", { name: "버리기" }).click();
    await expect(hunks(page)).toHaveCount(1);
    expect(await sent(page, "discardHunk")).toEqual([expect.objectContaining({ path: "src/graph/lanes.ts", hunk: 0, lines: null })]);
  });

  test("discard chosen lines asks with the count and sends their indexes", async ({ page }) => {
    await open(page, "main", INLINE);
    await select(page, unstagedList(page), "lanes.ts");
    const lines = diff(page).locator(".dl.add.pickable");
    await lines.first().click();
    await hunks(page).first().getByRole("button", { name: "선택한 줄 버리기" }).click();
    const d = dialog(page);
    await expect(d).toContainText("선택한 줄 버리기");
    await expect(d).toContainText("고른 줄 1개의 변경을 작업 폴더에서 버립니다");
    const row = file(unstagedList(page), "lanes.ts").locator(".pm");
    const before = await row.innerText();
    await d.getByRole("button", { name: "버리기" }).click();
    await expect.poll(() => row.innerText()).not.toBe(before);
    const req = (await sent(page, "discardHunk"))[0];
    expect(req).toMatchObject({ path: "src/graph/lanes.ts", hunk: 0 });
    expect(req.lines).toHaveLength(1);
  });
});

test.describe("ignore", () => {
  test("untracked file: menu lists file, extension and folder patterns", async ({ page }) => {
    await open(page, "main");
    await file(unstagedList(page), "ConnectionTimeoutSettingsPanel.tsx").click({ button: "right" });
    const items = menu(page).getByRole("menuitem").filter({ hasText: "무시" });
    await expect(items).toHaveCount(3);
    await expect(items.nth(0)).toHaveText(/^src\/components\/settings\/advanced\/experimental\/connection\/timeouts\/ConnectionTimeoutSettingsPanel\.tsx 무시$/);
    await expect(items.nth(1)).toHaveText("*.tsx 무시");
    await expect(items.nth(2)).toHaveText("src/components/settings/advanced/experimental/connection/timeouts/ 무시");
  });

  test("ignoring the extension hides the file and adds a .gitignore change", async ({ page }) => {
    await open(page, "main");
    await file(unstagedList(page), "ConnectionTimeoutSettingsPanel.tsx").click({ button: "right" });
    await pick(page, "*.tsx 무시");
    await expect(file(unstagedList(page), "ConnectionTimeoutSettingsPanel.tsx")).toHaveCount(0);
    await expect(file(unstagedList(page), ".gitignore")).toHaveCount(1);
    expect(await sent(page, "ignore")).toEqual([expect.objectContaining({ pattern: "*.tsx" })]);
    await file(unstagedList(page), ".gitignore").click();
    await expect(diff(page).locator(".dl.add")).toContainText("*.tsx");
  });

  test("tracked files have no ignore entries (only untracked ones)", async ({ page }) => {
    await open(page, "main");
    await file(unstagedList(page), "svg-renderer.ts").click({ button: "right" });
    await expect(menu(page).getByRole("menuitem").filter({ hasText: "무시" })).toHaveCount(0);
  });
});

test.describe("diff views", () => {
  test("binary non-image shows the message and no hunks", async ({ page }) => {
    await open(page, "main", { flags: ["binfile"] });
    await select(page, unstagedList(page), "data.bin");
    await expect(diff(page)).toContainText("바이너리 파일이라 바뀐 내용을 보여 줄 수 없습니다.");
    await expect(hunks(page)).toHaveCount(0);
    await expect(file(unstagedList(page), "data.bin").locator(".bin")).toHaveText("바이너리");
    // No view options without lines.
    await expect(diff(page).getByRole("radiogroup", { name: "보기 방식" })).toHaveCount(0);
    await expect(diff(page).getByRole("button", { name: "줄 바꿈" })).toHaveCount(0);
  });

  test("image diff shows before and after PNGs", async ({ page }) => {
    await open(page, "binary");
    const imgs = diff(page).locator(".imgdiff");
    await expect(imgs).toBeVisible();
    await expect(imgs.locator("figcaption")).toHaveText(["이전", "이후"]);
    const before = imgs.getByRole("img", { name: "이전" });
    const after = imgs.getByRole("img", { name: "이후" });
    await expect(before).toBeVisible();
    await expect(after).toBeVisible();
    expect(await before.getAttribute("src")).toMatch(/^data:image\/png;base64,/);
    expect(await before.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBe(48);
    expect([...new Set((await sent(page, "blob")).map((b) => b.rev))].sort()).toEqual([":", null].sort());
    // Staged: HEAD against the index, and the two pictures differ.
    await file(unstagedList(page), "logo.png").dblclick();
    await file(stagedList(page), "logo.png").click();
    const staged = diff(page).locator(".imgdiff");
    await expect(staged.getByRole("img", { name: "이후" })).toBeVisible();
    expect(await staged.getByRole("img", { name: "이전" }).getAttribute("src")).not.toBe(await staged.getByRole("img", { name: "이후" }).getAttribute("src"));
  });

  test("image diff: a side that doesn't exist says 없음, and a changed image loads again", async ({ page }) => {
    await open(page, "binary", { flags: ["newimg"] });
    const imgs = diff(page).locator(".imgdiff");
    await expect(imgs.locator("figure").first()).toContainText("없음");
    await expect(imgs.getByRole("img", { name: "이후" })).toBeVisible();
    const reads = async () => (await sent(page, "blob")).filter((b) => b.path === "assets/logo.png" && b.rev === null).length;
    const before = await reads();
    await file(unstagedList(page), "canvas.ts").click();
    await file(unstagedList(page), "logo.png").click();
    await expect(imgs.getByRole("img", { name: "이후" })).toBeVisible();
    expect(await reads()).toBeGreaterThan(before);
  });

  test("LFS file: badge and pointer summary with sizes", async ({ page }) => {
    await open(page, "extras", { waitFor: "repo" });
    const psd = file(unstagedList(page), "mockup.psd");
    await expect(psd.locator(".ftag")).toHaveText("LFS");
    await psd.click();
    await expect(diff(page).locator(".diff-msg.lfs")).toContainText("Git LFS 파일 1.0 MB에서 2.0 MB로 바뀜");
    // A non-image LFS file shows no before/after pictures and no hunk lines.
    await expect(diff(page).locator(".imgdiff")).toHaveCount(0);
    await expect(hunks(page)).toHaveCount(0);
  });

  test("LFS image: pointer summary plus a box for the object the server lacks", async ({ page }) => {
    await open(page, "main", { flags: ["lfsimg"] });
    const png = file(unstagedList(page), "hero.png");
    await expect(png.locator(".ftag")).toHaveText("LFS");
    await png.click();
    await expect(diff(page).locator(".diff-msg.lfs")).toContainText("Git LFS 파일 40 KB에서 80 KB로 바뀜");
    const imgs = diff(page).locator(".imgdiff");
    await expect(imgs.getByRole("img", { name: "이전" })).toBeVisible();
    await expect(imgs.locator(".lfs-box")).toContainText("LFS 파일 (80 KB)");
    await expect(imgs.locator(".lfs-box")).toHaveAttribute("data-tip", "서버에 LFS 객체가 없어 포인터만 있습니다");
  });

  test("syntax highlighting and word marks", async ({ page }) => {
    await open(page, "main", { flags: ["worddiff"] });
    await select(page, unstagedList(page), "lanes.ts");
    await expect(diff(page).locator(".cd [class*=hljs-]").first()).toBeVisible();
    await select(page, unstagedList(page), "colors.ts");
    const marks = diff(page).locator(".dl .wd");
    await expect(marks).toHaveCount(2);
    await expect(marks.nth(0)).toHaveText("pop");
    await expect(marks.nth(1)).toHaveText("shift");
    await expect(diff(page).locator(".dl.del .wd")).toHaveText("pop");
    await expect(diff(page).locator(".dl.add .wd")).toHaveText("shift");
    // Highlighting still applies around the marked word.
    await expect(diff(page).locator(".dl.add .cd .hljs-keyword")).toHaveText("const");
  });

  test("wrap toggle is remembered", async ({ page }) => {
    await open(page, "main", INLINE);
    await select(page, unstagedList(page), "lanes.ts");
    const btn = diff(page).getByRole("button", { name: "줄 바꿈", exact: true });
    await expect(btn).toHaveAttribute("aria-pressed", "false");
    await expect(diff(page).locator(".diff-body")).not.toHaveClass(/wrap/);
    await btn.click();
    await expect(diff(page).getByRole("button", { name: "줄 바꿈 끄기" })).toHaveAttribute("aria-pressed", "true");
    await expect(diff(page).locator(".diff-body")).toHaveClass(/wrap/);
    expect(await page.evaluate(() => localStorage.getItem("ratatosk.diffWrap"))).toBe("true");
    await diff(page).getByRole("button", { name: "줄 바꿈 끄기" }).click();
    await expect(diff(page).locator(".diff-body")).not.toHaveClass(/wrap/);
  });

  test("ignore whitespace hides the staging buttons and refetches", async ({ page }) => {
    await open(page, "main");
    await select(page, unstagedList(page), "lanes.ts");
    await expect(diff(page).locator(".hunk-btn")).not.toHaveCount(0);
    await expect(diff(page).locator(".dl.pickable")).not.toHaveCount(0);
    const ws = diff(page).getByRole("button", { name: "공백 무시" });
    await ws.click();
    await expect(ws).toHaveAttribute("aria-pressed", "true");
    await expect(diff(page).locator(".hunk-btn")).toHaveCount(0);
    await expect(diff(page).locator(".dl.pickable")).toHaveCount(0);
    expect((await sent(page, "diff")).some((r) => r.ignoreWhitespace === true)).toBe(true);
    await ws.click();
    await expect(diff(page).locator(".hunk-btn")).not.toHaveCount(0);
    await expect(ws).toHaveAttribute("aria-pressed", "false");
  });

  test("diff header names the file, its state and its line counts", async ({ page }) => {
    await open(page, "main");
    await select(page, unstagedList(page), "lanes.ts");
    const head = diff(page).locator(".dov-head");
    await expect(head.locator(".dov-path")).toHaveText("src/graph/lanes.ts");
    await expect(head.locator(".dov-dir")).toHaveText("src/graph/");
    await expect(head.locator(".dov-state")).toHaveText("스테이징 안 됨");
    const counts = await file(unstagedList(page), "lanes.ts").locator(".pm").innerText();
    expect((await head.locator(".pm").innerText()).replace(/\s+/g, "")).toBe(counts.replace(/\s+/g, ""));
    await select(page, stagedList(page), "lanes.ts");
    await expect(head.locator(".dov-state")).toHaveText("스테이징됨");
  });
});

test.describe("diff pane over the graph", () => {
  test("bigdiff preset opens the pane: split by default, switch to inline, Esc closes", async ({ page }) => {
    await open(page, "bigdiff");
    const ov = diff(page);
    await expect(ov).toBeVisible();
    await expect(ov).toHaveAttribute("role", "region");
    await expect(ov.locator(".dov-path")).toHaveText("src/graph/lanes.ts");
    const mode = ov.getByRole("radiogroup", { name: "보기 방식" });
    await expect(mode.getByRole("radio", { name: "나란히" })).toHaveAttribute("aria-checked", "true");
    await expect(ov.locator(".diff-body.split")).toBeVisible();
    await expect(ov.locator(".srow").first()).toBeVisible();
    await expect(ov.locator(".scell").first()).toBeVisible();
    // Side-by-side wraps by itself: no separate toggle.
    await expect(ov.getByRole("button", { name: "줄 바꿈" })).toHaveCount(0);

    await mode.getByRole("radio", { name: "한 줄로" }).click();
    await expect(ov.locator(".diff-body.inline")).toBeVisible();
    await expect(ov.locator(".srow")).toHaveCount(0);
    // Two number columns in the big inline view.
    await expect(ov.locator(".dl .gut .ln").first()).toBeVisible();
    expect(await ov.locator(".dl").first().locator(".gut .ln").count()).toBe(2);
    expect(await page.evaluate(() => localStorage.getItem("ratatosk.diffMode"))).toBe('"inline"');
    await ov.getByRole("button", { name: "줄 바꿈" }).click();
    await expect(ov.locator(".diff-body")).toHaveClass(/wrap/);

    await page.keyboard.press("Escape");
    await expect(ov).toHaveCount(0);
    await expect(file(unstagedList(page), "lanes.ts")).not.toHaveClass(/cur/);
  });

  test("the chosen mode is remembered and the close button works", async ({ page }) => {
    await open(page, "bigdiff", { storage: { "ratatosk.diffMode": '"inline"' } });
    const ov = diff(page);
    await expect(ov.locator(".diff-body.inline")).toBeVisible();
    await expect(ov.getByRole("radio", { name: "한 줄로" })).toHaveAttribute("aria-checked", "true");
    await ov.getByRole("button", { name: "닫기" }).click();
    await expect(ov).toHaveCount(0);
    // Focus goes back to the file's row; a click opens the diff again.
    await expect(file(unstagedList(page), "lanes.ts")).toBeFocused();
    await select(page, unstagedList(page), "lanes.ts");
    await expect(diff(page).locator(".diff-body.inline")).toBeVisible();
  });

  test("covers the graph pane and leaves the graph as it was", async ({ page }) => {
    await open(page, "main");
    const graph = view(page).locator(".graph-pane");
    const scroller = graph.locator(".grows");
    await scroller.evaluate((el) => (el.scrollTop = 300));
    await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBe(300);
    await select(page, unstagedList(page), "canvas.ts");
    // All of the pane but the status bar docked at its bottom.
    const pane = (await graph.boundingBox())!;
    const bar = (await graph.locator(".statusbar").boundingBox())!;
    expect(await diff(page).boundingBox()).toEqual({ ...pane, height: bar.y - pane.y });
    await page.keyboard.press("Escape");
    await expect(diff(page)).toHaveCount(0);
    expect(await scroller.evaluate((el) => el.scrollTop)).toBe(300);
  });

  test("Enter on a row moves focus into the diff; Esc gives it back to the row", async ({ page }) => {
    await open(page, "main");
    const row = file(unstagedList(page), "canvas.ts");
    await row.focus();
    await page.keyboard.press("Enter");
    await expect(diff(page).locator(".dov-path")).toHaveText("src/graph/canvas.ts");
    await expect(diff(page).locator(".diff-body")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(diff(page)).toHaveCount(0);
    await expect(row).toBeFocused();
    // A click opens it again without taking focus from the list.
    await row.click();
    await expect(diff(page).locator(".diff-body")).toBeVisible();
    await expect(row).toBeFocused();
  });

  test("↑/↓ in the list keeps focus there and the diff follows", async ({ page }) => {
    await open(page, "main");
    await select(page, unstagedList(page), "lanes.ts");
    await expect(file(unstagedList(page), "lanes.ts")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(diff(page).locator(".dov-path")).toHaveText("src/graph/canvas.ts");
    await expect(file(unstagedList(page), "canvas.ts")).toBeFocused();
  });

  test("previous and next file: buttons, Alt+↑/↓ and the counter run across both lists", async ({ page }) => {
    await open(page, "main");
    const un = unstagedList(page);
    const total = (await un.getByRole("option").count()) + (await stagedList(page).getByRole("option").count());
    await select(page, un, "lanes.ts");
    const nav = diff(page).getByRole("group", { name: "파일 이동" });
    await expect(nav.locator(".dov-count")).toHaveText(`1/${total}`);
    await expect(nav.getByRole("button", { name: "이전 파일" })).toBeDisabled();
    await nav.getByRole("button", { name: "다음 파일" }).click();
    await expect(diff(page).locator(".dov-path")).toHaveText("src/graph/canvas.ts");
    await expect(file(un, "canvas.ts")).toHaveClass(/cur/);
    await expect(nav.locator(".dov-count")).toHaveText(`2/${total}`);
    // Alt+↓ from inside the diff, through the end of the unstaged list into the staged one.
    await diff(page).locator(".diff-body").focus();
    for (let i = 2; i < total; i++) {
      await page.keyboard.press("Alt+ArrowDown");
      await expect(nav.locator(".dov-count")).toHaveText(`${i + 1}/${total}`);
    }
    await expect(stagedList(page).locator(".f.cur")).toHaveCount(1);
    await expect(nav.getByRole("button", { name: "다음 파일" })).toBeDisabled();
    await page.keyboard.press("Alt+ArrowUp");
    await expect(nav.locator(".dov-count")).toHaveText(`${total - 1}/${total}`);
  });

  test("file buttons in the header: stage, then unstage from the same place", async ({ page }) => {
    await open(page, "main");
    await select(page, unstagedList(page), "canvas.ts");
    const head = diff(page).locator(".dov-head");
    await expect(head.getByRole("button", { name: "변경 버리기" })).toBeVisible();
    await head.getByRole("button", { name: "파일 스테이징" }).click();
    // The diff follows the file into the staged list.
    await expect(head.locator(".dov-state")).toHaveText("스테이징됨");
    expect(await sent(page, "stage")).toEqual([expect.objectContaining({ paths: ["src/graph/canvas.ts"] })]);
    await expect(file(stagedList(page), "canvas.ts")).toHaveClass(/cur/);
    await head.getByRole("button", { name: "파일 빼기" }).click();
    await expect(head.locator(".dov-state")).toHaveText("스테이징 안 됨");
    expect(await sent(page, "unstage")).toHaveLength(1);
    // Discarding asks first.
    await head.getByRole("button", { name: "변경 버리기" }).click();
    await expect(dialog(page)).toContainText("canvas.ts의 스테이징 안 된 변경을 버립니다");
    await dialog(page).getByRole("button", { name: "취소" }).click();
    await expect(diff(page)).toBeVisible();
  });

  test("side by side: lines are picked on either side and staged", async ({ page }) => {
    await open(page, "main");
    await select(page, unstagedList(page), "lanes.ts");
    await expect(diff(page).locator(".diff-body.split")).toBeVisible();
    const added = hunks(page).first().locator(".scell.add.pickable");
    await added.first().click();
    await expect(added.first()).toHaveAttribute("aria-checked", "true");
    await expect(hunks(page).first().locator(".hunk-title")).toHaveText("줄 1개 선택함");
    // Context cells on both sides are not pickable.
    await expect(diff(page).locator(".scell:not(.add):not(.del).pickable")).toHaveCount(0);
    await hunks(page).first().getByRole("button", { name: "선택한 줄 스테이징" }).click();
    await expect.poll(async () => (await sent(page, "stageLines")).length + (await sent(page, "stageHunk")).length).toBe(1);
  });

  test("history from the file menu covers the pane; Esc closes it first, then the diff", async ({ page }) => {
    await open(page, "main");
    await select(page, unstagedList(page), "canvas.ts");
    await file(unstagedList(page), "canvas.ts").click({ button: "right" });
    await pick(page, "파일 기록");
    const hist = page.getByRole("region", { name: "파일 기록" });
    await expect(hist).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(hist).toHaveCount(0);
    await expect(diff(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(diff(page)).toHaveCount(0);
  });

  test("Esc in the commit message box leaves the diff open", async ({ page }) => {
    await open(page, "main");
    await select(page, unstagedList(page), "canvas.ts");
    await view(page).getByRole("textbox", { name: "커밋 메시지" }).click();
    await page.keyboard.press("Escape");
    await expect(diff(page)).toBeVisible();
  });

  test("huge file: truncated note, header counts are the whole file", async ({ page }) => {
    await open(page, "huge");
    const row = file(unstagedList(page), "huge-log.json");
    await expect(row).toHaveClass(/cur/);
    await expect(diff(page).locator(".diff-msg.trunc")).toContainText("너무 길어서 앞부분만 보여 줍니다");
    // The cut-off hunk can't be staged line by line or by hunk.
    await expect(diff(page).locator(".hunk-btn")).toHaveCount(0);
    await expect(diff(page).locator(".dl.pickable")).toHaveCount(0);
    const counts = await row.locator(".pm").innerText();
    const head = diff(page).locator(".dov-head .pm");
    await expect(head).toContainText("+4");
    await expect(head).toContainText("-327");
    expect(counts.replace(/\s/g, "")).toBe((await head.innerText()).replace(/\s/g, ""));
    // The note spans the visible width, not the scrollbar.
    const note = await diff(page).locator(".diff-msg.trunc").boundingBox();
    expect(Math.round(note!.width)).toBe(await diff(page).locator(".diff-body").evaluate((el) => el.clientWidth));
  });

  test("commit files open in the pane with the commit's SHA; a second click closes it", async ({ page }) => {
    await open(page, "commit");
    const files = view(page).getByRole("listbox", { name: "바뀐 파일" }).getByRole("option");
    await files.first().click();
    const pane = diff(page);
    await expect(pane).toBeVisible();
    await expect(pane.locator(".dov-state")).toHaveText(/^[0-9a-f]{7}$/);
    await expect(pane.locator(".hunk-btn")).toHaveCount(0);
    await expect(pane.locator(".dov-acts")).toHaveCount(0);
    const n = await files.count();
    await expect(pane.locator(".dov-count")).toHaveText(`1/${n}`);
    let open1 = files.first();
    if (n > 1) {
      await pane.getByRole("button", { name: "다음 파일" }).click();
      await expect(files.nth(1)).toHaveClass(/cur/);
      open1 = files.nth(1);
    }
    await open1.click();
    await expect(pane).toHaveCount(0);
  });
});
