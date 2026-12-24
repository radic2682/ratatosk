// Drag and drop on the graph with real mouse moves: branch chips (merge / rebase / reset / new branch),
// commit reordering and squash/fixup inside the unpushed run, and every refusal.
import type { Locator, Page } from "@playwright/test";
import { dialog, expect, menu, open, pick, rows, test, view } from "./fixtures";
import { chip, confirmBtn, currentBranch, localRow, openPlain, rowWithChip, tb, toolbarStash } from "./gitops";

type Where = "before" | "onto" | "after";

/** Drags from the middle of `from` to `to` (a locator, with a vertical zone for rows) using real pointer events. */
async function drag(page: Page, from: Locator, to: Locator, where: Where = "onto", opts: { drop?: boolean; hold?: () => Promise<void> } = {}) {
  await from.scrollIntoViewIfNeeded();
  const a = (await from.boundingBox())!;
  const b = (await to.boundingBox())!;
  const x = (box: { x: number; width: number }) => box.x + box.width / 2;
  await page.mouse.move(x(a), a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(x(a) + 8, a.y + a.height / 2 + 8, { steps: 3 });
  const ty = where === "before" ? b.y + b.height * 0.1 : where === "after" ? b.y + b.height * 0.9 : b.y + b.height / 2;
  await page.mouse.move(x(b), ty, { steps: 12 });
  if (opts.hold) await opts.hold();
  if (opts.drop !== false) await page.mouse.up();
}

const row = (page: Page, i: number) => rows(page).nth(i);
const msgOf = async (page: Page, i: number) => ((await row(page, i).locator(".c-msg").textContent()) ?? "").trim();
/** Newest commit messages, for a clean work tree (no work-in-progress row). */
const topMsgs = async (page: Page, n: number) => (await rows(page).locator(".c-msg").allTextContents()).slice(0, n).map((s) => s.trim());
const expectTop = (page: Page, expected: string[]) => expect.poll(() => topMsgs(page, expected.length)).toEqual(expected);
const bubble = (page: Page) => page.locator(".drag-refuse");

/** Stashes every change so commits may be moved. */
async function clean(page: Page) {
  await toolbarStash(page);
  await dialog(page).getByRole("button", { name: "모두 Stash" }).click();
  await expect(view(page).locator(".grow.wip")).toHaveCount(0);
}

test.describe("reorder and squash commits", () => {
  test.beforeEach(async ({ page }) => {
    await openPlain(page);
    await clean(page);
  });

  // With no work-in-progress row the three unpushed commits are rows 0..2: newest first.
  test("the unpushed commits are draggable, others are not (cursor class)", async ({ page }) => {
    for (let i = 0; i < 3; i++) await expect(row(page, i)).toHaveClass(/movable/);
    await expect(row(page, 3)).not.toHaveClass(/movable/);
  });

  test("drag the newest commit below the oldest: confirm dialog lists the new order, confirming rewrites history", async ({ page }) => {
    const [a, b, c] = [await msgOf(page, 0), await msgOf(page, 1), await msgOf(page, 2)];
    await drag(page, row(page, 0), row(page, 2), "after", { hold: async () => expect(page.locator(".drop-line.on")).toBeVisible() });
    const d = dialog(page);
    await expect(d).toContainText("커밋 순서 바꾸기");
    await expect(d).toContainText("이 순서로 다시 쌓습니다. 커밋 SHA가 바뀌고, Ctrl+Z로 되돌릴 수 있습니다.");
    // Newest first in the list; the moved commit is marked.
    await expect(d.locator(".reorder-list li .reorder-t")).toHaveText([b, c, a]);
    await expect(d.locator(".reorder-list li.moved .reorder-t")).toHaveText(a);
    await confirmBtn(page, "커밋 3개 순서 바꾸기").click();
    await expectTop(page, [b, c, a].map((s) => s));
    await expect(tb(page, /^커밋 정리 되돌리기/)).toBeVisible();
    // The branch chip follows the new tip.
    await expect(rowWithChip(page, "feature/graph-canvas").locator(".c-msg")).toHaveText(b);
  });

  test("a reorder git refuses says why", async ({ page }) => {
    await drag(page, row(page, 0), row(page, 2), "after");
    await expect(dialog(page)).toContainText("커밋 순서 바꾸기");
    // The branch moves on while the question is open: the plan no longer fits.
    await page.evaluate(() => (window as unknown as { __ratatoskMock: { addCommits: (n: number) => void } }).__ratatoskMock.addCommits(1));
    await expect(rows(page).first()).toContainText("Remote commit");
    await confirmBtn(page, /순서 바꾸기/).click();
    await expect(dialog(page)).toContainText("커밋 정리를 하지 못했습니다");
  });

  test("drag the oldest commit above the newest", async ({ page }) => {
    const [a, b, c] = [await msgOf(page, 0), await msgOf(page, 1), await msgOf(page, 2)];
    await drag(page, row(page, 2), row(page, 0), "before");
    await expect(dialog(page).locator(".reorder-list li .reorder-t")).toHaveText([c, a, b]);
    await confirmBtn(page, "커밋 3개 순서 바꾸기").click();
    await expectTop(page, [c, a, b]);
  });

  test("swapping two neighbours rewrites only those two", async ({ page }) => {
    await drag(page, row(page, 0), row(page, 1), "after");
    await expect(dialog(page)).toContainText("커밋 2개 순서 바꾸기");
    await expect(dialog(page).locator(".reorder-list li")).toHaveCount(2);
  });

  test("cancel in the dialog changes nothing", async ({ page }) => {
    const before = await topMsgs(page, 3);
    await drag(page, row(page, 0), row(page, 2), "after");
    await confirmBtn(page, "취소").click();
    await expectTop(page, before);
  });

  test("dropping where nothing changes (on its own slot) does nothing", async ({ page }) => {
    await drag(page, row(page, 1), row(page, 1), "before");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await drag(page, row(page, 1), row(page, 1), "after");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("menu")).toHaveCount(0);
  });

  test("drop on the middle of another commit: squash (합치기) melds the dragged one into it", async ({ page }) => {
    const [a, b, c] = [await msgOf(page, 0), await msgOf(page, 1), await msgOf(page, 2)];
    void a;
    await drag(page, row(page, 0), row(page, 1), "onto", { hold: async () => expect(row(page, 1)).toHaveClass(/drop-onto/) });
    const m = menu(page);
    await expect(m).toContainText(/[0-9a-f]{7}을 [0-9a-f]{7}에|[0-9a-f]{7}를 [0-9a-f]{7}에/);
    await expect(m.getByRole("menuitem", { name: /합치기 \(squash\)/ })).toBeVisible();
    await expect(m.getByRole("menuitem", { name: /흡수 \(fixup\)/ })).toBeVisible();
    await pick(page, /합치기 \(squash\)/);
    // The two became one commit that keeps the lower one's message; no confirm dialog.
    await expectTop(page, [b, c]);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(rows(page).nth(3).locator(".c-msg")).not.toHaveText(b);
  });

  test("drop on the middle of a commit: fixup (흡수)", async ({ page }) => {
    const [a, b] = [await msgOf(page, 0), await msgOf(page, 1)];
    await drag(page, row(page, 2), row(page, 0), "onto");
    await pick(page, /흡수 \(fixup\)/);
    // The oldest is absorbed into the newest: two commits are left, the newest message stays on top.
    await expectTop(page, [a, b]);
  });

  test("Esc during the drag cancels it", async ({ page }) => {
    const before = await topMsgs(page, 3);
    await drag(page, row(page, 0), row(page, 2), "after", { drop: false });
    await expect(view(page).locator(".drag-ghost")).toBeVisible();
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(view(page).locator(".drag-ghost")).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expectTop(page, before);
  });

  test("a commit outside the unpushed run is not a target", async ({ page }) => {
    await drag(page, row(page, 0), row(page, 6), "onto");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("menu")).toHaveCount(0);
  });
});

test.describe("refusals", () => {
  test("the work-in-progress row can't be moved (explained, no ghost)", async ({ page }) => {
    await openPlain(page);
    await drag(page, view(page).locator(".grow.wip"), row(page, 3), "after", { drop: false });
    await expect(view(page).locator(".drag-ghost")).toHaveCount(0);
    await expect(bubble(page)).toHaveText("작업 중인 변경은 옮길 수 없습니다.");
    await page.mouse.up();
    await expect(bubble(page)).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("with uncommitted changes: commit first or stash", async ({ page }) => {
    await openPlain(page);
    await drag(page, row(page, 1), row(page, 3), "after", { drop: false });
    await expect(bubble(page)).toHaveText("바뀐 파일을 먼저 커밋하거나 Stash하세요.");
    await expect(view(page).locator(".drag-ghost")).toHaveCount(0);
    await page.mouse.up();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("a pushed commit", async ({ page }) => {
    await openPlain(page);
    await clean(page);
    await drag(page, rowWithChip(page, "origin/feature/graph-canvas"), row(page, 0), "before", { drop: false });
    await expect(bubble(page)).toHaveText("Push한 커밋은 옮길 수 없습니다.");
    await page.mouse.up();
  });

  test("a commit below the unpushed run counts as pushed", async ({ page }) => {
    await openPlain(page);
    await clean(page);
    await drag(page, row(page, 12), row(page, 1), "before", { drop: false });
    await expect(bubble(page)).toHaveText("Push한 커밋은 옮길 수 없습니다.");
    await page.mouse.up();
  });

  test("a commit above the checked-out branch's run: only its own unpushed commits move", async ({ page }) => {
    await openPlain(page);
    await clean(page);
    await localRow(page, "main").dblclick();
    await confirmBtn(page, "전환").click();
    await expect(currentBranch(page)).toHaveText("main");
    await drag(page, row(page, 1), row(page, 3), "after", { drop: false });
    await expect(bubble(page)).toHaveText("main의 Push하지 않은 커밋끼리만 옮길 수 있습니다.");
    await page.mouse.up();
  });

  test("a merge commit", async ({ page }) => {
    await openPlain(page);
    await clean(page);
    await view(page).locator(".grows").evaluate((e) => (e.scrollTop = 600));
    const merge = rows(page).filter({ hasText: /Merge branch/ }).first();
    await expect(merge).toBeVisible();
    await drag(page, merge, merge, "before", { drop: false });
    await expect(bubble(page)).toHaveText("Merge 커밋은 옮길 수 없습니다.");
    await page.mouse.up();
  });

  test("while a cherry-pick is in progress", async ({ page }) => {
    await openPlain(page);
    await clean(page);
    // Without the work-in-progress row this is the commit the mock refuses to apply cleanly.
    await expect(row(page, 11).locator(".c-msg")).toHaveText("inotify 한도 넘으면 주기 확인으로 전환");
    await row(page, 11).click({ button: "right" });
    await pick(page, "Cherry-pick");
    await expect(view(page).locator(".op-bar")).toContainText("Cherry-pick 중");
    await drag(page, row(page, 1), row(page, 3), "after", { drop: false });
    await expect(bubble(page)).toHaveText("진행 중인 작업을 먼저 끝내세요.");
    await page.mouse.up();
  });

  test("detached HEAD: no commit can be moved", async ({ page }) => {
    await open(page, "detached");
    await drag(page, row(page, 3), row(page, 6), "after", { drop: false });
    await expect(bubble(page)).toHaveText("분리된 HEAD에서는 쓸 수 없습니다");
    await page.mouse.up();
  });

  test("a click without moving still selects the row (no drag starts)", async ({ page }) => {
    await openPlain(page);
    await row(page, 4).click();
    await expect(row(page, 4)).toHaveClass(/sel/);
    await expect(view(page).locator(".drag-ghost")).toHaveCount(0);
  });
});

test.describe("branch chips", () => {
  test("a branch chip onto another branch's chip: Merge or Rebase menu; Merge asks, then merges", async ({ page }) => {
    await openPlain(page);
    await drag(page, chip(page, "feature/search-21"), chip(page, "feature/graph-canvas"), "onto", { hold: async () => expect(chip(page, "feature/graph-canvas")).toHaveClass(/drop/) });
    const m = menu(page);
    await expect(m.getByRole("menuitem")).toHaveCount(2);
    await expect(m.getByRole("menuitem", { name: /^feature\/search-21[을를] feature\/graph-canvas에 Merge$/ })).toBeVisible();
    await expect(m.getByRole("menuitem", { name: /^feature\/search-21[을를] feature\/graph-canvas 위로 Rebase$/ })).toBeVisible();
    await m.getByRole("menuitem", { name: /Merge$/ }).click();
    await expect(dialog(page)).toContainText("feature/search-21을 feature/graph-canvas에 Merge합니다.");
    await confirmBtn(page, "Merge").click();
    await expect(rows(page).nth(1).locator(".c-msg")).toHaveText("Merge branch 'feature/search-21'");
    await expect(currentBranch(page)).toHaveText("feature/graph-canvas");
  });

  test("Rebase from a branch that isn't checked out switches to it first", async ({ page }) => {
    await openPlain(page);
    await drag(page, chip(page, "feature/search-21"), chip(page, "feature/graph-canvas"), "onto");
    await menu(page).getByRole("menuitem", { name: /Rebase$/ }).hover();
    await expect(page.locator(".tooltip", { hasText: "전환한 뒤 Rebase합니다." })).toBeVisible();
    await menu(page).getByRole("menuitem", { name: /Rebase$/ }).click();
    await expect(dialog(page)).toContainText("전환하고 그 커밋을 feature/graph-canvas 위로 다시 쌓습니다. 커밋 SHA가 바뀝니다.");
    await confirmBtn(page, "Rebase").click();
    await expect(currentBranch(page)).toHaveText("feature/search-21");
    await expect(tb(page, /^Rebase 되돌리기/)).toBeVisible();
  });

  test("the checked-out branch onto a remote chip: only Rebase (a remote branch can't be merged into)", async ({ page }) => {
    await openPlain(page);
    await drag(page, chip(page, "feature/graph-canvas"), chip(page, "origin/main"), "onto");
    await expect(menu(page).getByRole("menuitem")).toHaveCount(1);
    await expect(menu(page).getByRole("menuitem", { name: /위로 Rebase$/ })).toContainText("origin/main");
    await menu(page).getByRole("menuitem", { name: /위로 Rebase$/ }).click();
    await expect(dialog(page)).toContainText("feature/graph-canvas의 커밋을 origin/main 위로 다시 쌓습니다.");
    await confirmBtn(page, "Rebase").click();
    await expect(currentBranch(page)).toHaveText("feature/graph-canvas");
    await expect(tb(page, /^Rebase 되돌리기: origin\/main$/)).toBeVisible();
  });

  test("a branch chip onto its own chip does nothing", async ({ page }) => {
    await openPlain(page);
    await drag(page, chip(page, "feature/search-21"), chip(page, "feature/search-21"), "onto");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("onto a commit row: Reset (current branch only) and new branch from there", async ({ page }) => {
    await openPlain(page);
    const target = row(page, 6);
    const msg = await msgOf(page, 6);
    await drag(page, chip(page, "feature/graph-canvas"), target, "onto", { hold: async () => expect(target).toHaveClass(/drop-row/) });
    const m = menu(page);
    await expect(m.getByRole("menuitem", { name: /Reset…$/ })).toBeEnabled();
    await expect(m.getByRole("menuitem", { name: "여기서 브랜치 만들기…" })).toBeVisible();
    await m.getByRole("menuitem", { name: /Reset…$/ }).click();
    // The same pointer position opens the mode menu.
    await expect(menu(page)).toContainText("여기로 Reset");
    for (const mode of ["Soft", "Mixed", "Hard"]) await expect(menu(page).getByRole("menuitem", { name: mode })).toBeVisible();
    await pick(page, "Mixed");
    await expect(dialog(page)).toContainText("Mixed Reset");
    await confirmBtn(page, "Reset").click();
    await expect(rowWithChip(page, "feature/graph-canvas").locator(".c-msg")).toHaveText(msg);
  });

  test("Hard reset from a drop starts with the cancel button focused", async ({ page }) => {
    await openPlain(page);
    await drag(page, chip(page, "feature/graph-canvas"), row(page, 6), "onto");
    await pick(page, /Reset…$/);
    await pick(page, "Hard");
    await expect(dialog(page).getByRole("button", { name: "취소" })).toBeFocused();
  });

  test("another branch's chip onto a commit: Reset is disabled, the new-branch item works", async ({ page }) => {
    await openPlain(page);
    await drag(page, chip(page, "feature/search-21"), row(page, 5), "onto");
    const reset = menu(page).getByRole("menuitem", { name: /Reset…$/ });
    await expect(reset).toBeDisabled();
    await reset.hover();
    await expect(page.locator(".tooltip", { hasText: "현재 브랜치만 Reset할 수 있습니다." })).toBeVisible();
    const msg = await msgOf(page, 5);
    await pick(page, "여기서 브랜치 만들기…");
    await expect(dialog(page)).toContainText(/시작점: 커밋 [0-9a-f]{7}/);
    await dialog(page).getByRole("textbox").fill("dropped/here");
    await dialog(page).getByText("만들고 바로 전환").click();
    await dialog(page).getByRole("button", { name: "만들기" }).click();
    await expect(localRow(page, "dropped/here")).toBeVisible();
    await expect(rowWithChip(page, "dropped/here").locator(".c-msg")).toHaveText(msg);
  });

  test("a remote chip is not a drag source (it drags its commit row instead)", async ({ page }) => {
    await openPlain(page);
    await drag(page, chip(page, "origin/main"), row(page, 1), "before", { drop: false });
    await expect(view(page).locator(".drag-ghost.chip")).toHaveCount(0);
    await page.mouse.up();
  });

  test("Esc while dragging a chip cancels", async ({ page }) => {
    await openPlain(page);
    await drag(page, chip(page, "feature/search-21"), chip(page, "feature/graph-canvas"), "onto", { drop: false });
    await expect(view(page).locator(".drag-ghost.chip")).toBeVisible();
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(page.getByRole("menu")).toHaveCount(0);
  });

  test("detached HEAD: a drop offers Merge / Rebase with a switch first, and no Reset", async ({ page }) => {
    await open(page, "detached");
    const names = await view(page).locator(".graph-pane .ref[data-drag] .ref-t").allTextContents();
    expect(names.length).toBeGreaterThanOrEqual(2);
    await drag(page, chip(page, names[0]), chip(page, names[1]), "onto");
    const items = menu(page).getByRole("menuitem");
    await expect(items).toHaveCount(2);
    await items.first().hover();
    await expect(page.locator(".tooltip", { hasText: "전환한 뒤" })).toBeVisible();
  });
});
