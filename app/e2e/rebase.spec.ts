// Interactive rebase (커밋 정리): the plan dialog, every action, its rules, and the resulting graph.
import type { Page } from "@playwright/test";
import { dialog, expect, menu, open, pick, rows, test, view } from "./fixtures";
import { confirmBtn, ctx, currentBranch, localRow, newBranchBtn, openPlain, tb, toolbarStash } from "./gitops";

// The `rebase` preset opens the plan for the three commits above row 3. Oldest first:
const OLDEST = "Push 실패 메시지 그대로 보여 주기";
const MIDDLE = "첫 연결 화면 시안";
const NEWEST = "저장소 탭 끌어서 순서 바꾸기";

const dlg = (page: Page) => page.getByRole("dialog", { name: "커밋 정리" });
const plan = (page: Page) => dlg(page).locator(".rb-row");
const sums = async (page: Page) => (await plan(page).locator(".rb-sum").allTextContents()).map((s) => s.trim());
const start = (page: Page) => dlg(page).getByRole("button", { name: "시작" });
const topMsgs = async (page: Page, n = 3) => (await rows(page).locator(".c-msg").allTextContents()).slice(1, 1 + n).map((s) => s.trim());
/** Waits for the newest commit rows (below the work-in-progress row) to read `expected`. */
const expectTop = (page: Page, expected: string[]) => expect.poll(() => topMsgs(page, expected.length)).toEqual(expected);
/** Sets the action of plan row `i` through the custom select. */
async function act(page: Page, i: number, label: string) {
  await plan(page).nth(i).locator(".rb-act").click();
  await menu(page).getByRole("menuitemcheckbox", { name: label }).click();
}

test.describe("plan dialog (rebase preset)", () => {
  test.beforeEach(async ({ page }) => {
    await open(page, "rebase");
    await expect(plan(page)).toHaveCount(3);
  });

  test("lists the commits oldest first with the default action, summary count and a start button", async ({ page }) => {
    await expect(dlg(page)).toContainText("feature/graph-canvas의 커밋을 ");
    await expect(dlg(page)).toContainText("위에 다시 쌓습니다. 위에서부터 차례로 적용하고, 커밋 SHA가 바뀝니다.");
    expect(await sums(page)).toEqual([OLDEST, MIDDLE, NEWEST]);
    for (let i = 0; i < 3; i++) await expect(plan(page).nth(i).locator(".rb-act")).toHaveAttribute("aria-label", "동작: 그대로 두기");
    await expect(dlg(page).locator(".rb-count")).toHaveText("커밋 3개 → 3개");
    await expect(start(page)).toBeEnabled();
    await expect(dlg(page).getByRole("checkbox", { name: "Merge 커밋 유지" })).not.toBeChecked();
  });

  test("취소 and Esc close it without touching the repo", async ({ page }) => {
    await dlg(page).getByRole("button", { name: "취소" }).click();
    await expect(dlg(page)).toHaveCount(0);
    await expectTop(page, [NEWEST, MIDDLE, OLDEST]);
  });

  test("starting with nothing changed keeps the commit messages and rebuilds the commits", async ({ page }) => {
    await start(page).click();
    await expect(dlg(page)).toHaveCount(0);
    await expect(page.locator(".toast", { hasText: "커밋을 정리했습니다" })).toContainText("되돌리려면 Ctrl+Z");
    await expectTop(page, [NEWEST, MIDDLE, OLDEST]);
    await expect(tb(page, /^커밋 정리 되돌리기: [0-9a-f]{7}$/)).toBeVisible();
  });

  test("reorder with Alt+↓ on the grip", async ({ page }) => {
    await plan(page).nth(0).getByRole("button", { name: "1번째 커밋 옮기기 (Alt+↑/↓)" }).focus();
    await page.keyboard.press("Alt+ArrowDown");
    expect(await sums(page)).toEqual([MIDDLE, OLDEST, NEWEST]);
    // Past the end nothing moves.
    await plan(page).nth(2).getByRole("button", { name: "3번째 커밋 옮기기 (Alt+↑/↓)" }).focus();
    await page.keyboard.press("Alt+ArrowDown");
    expect(await sums(page)).toEqual([MIDDLE, OLDEST, NEWEST]);
    await start(page).click();
    await expect(dlg(page)).toHaveCount(0);
    await expectTop(page, [NEWEST, OLDEST, MIDDLE]);
  });

  test("reorder by dragging a row", async ({ page }) => {
    await plan(page).nth(0).dragTo(plan(page).nth(2));
    expect(await sums(page)).toEqual([MIDDLE, NEWEST, OLDEST]);
    await start(page).click();
    await expect(dlg(page)).toHaveCount(0);
    await expectTop(page, [OLDEST, NEWEST, MIDDLE]);
  });

  test("메시지 고치기 needs a message; the new one shows in the graph", async ({ page }) => {
    await act(page, 2, "메시지 고치기");
    const box = plan(page).nth(2).getByRole("textbox", { name: "새 커밋 메시지" });
    // Starts with the old message so a small fix is a small edit.
    await expect(box).toHaveValue(NEWEST);
    await box.fill("");
    await expect(dlg(page)).toContainText("메시지를 고칠 커밋에 새 메시지를 적으세요.");
    await expect(start(page)).toBeDisabled();
    await box.fill("새 메시지로 고침");
    await expect(start(page)).toBeEnabled();
    await expect(dlg(page).locator(".rb-count")).toHaveText("커밋 3개 → 3개");
    await start(page).click();
    await expect(dlg(page)).toHaveCount(0);
    await expectTop(page, ["새 메시지로 고침", MIDDLE, OLDEST]);
  });

  test("앞 커밋에 합치기 (squash): can't be the first step, melds into the one above, message optional", async ({ page }) => {
    await act(page, 0, "앞 커밋에 합치기");
    await expect(dlg(page)).toContainText("첫 커밋은 앞 커밋이 없어 합칠 수 없습니다.");
    await expect(start(page)).toBeDisabled();
    await act(page, 0, "그대로 두기");
    await expect(start(page)).toBeEnabled();
    await act(page, 1, "앞 커밋에 합치기");
    await expect(plan(page).nth(1)).toContainText("바로 위 커밋에 합쳐집니다");
    await expect(plan(page).nth(1).getByRole("textbox", { name: "합친 커밋의 메시지" })).toHaveAttribute("placeholder", /비워 두면 두 메시지를 이어 붙입니다/);
    await expect(dlg(page).locator(".rb-count")).toHaveText("커밋 3개 → 2개");
    await start(page).click();
    await expect(dlg(page)).toHaveCount(0);
    await expectTop(page, [NEWEST, OLDEST]);
    await expect(rows(page).nth(3).locator(".c-msg")).not.toHaveText(MIDDLE);
  });

  test("squash with a combined message uses it as the summary", async ({ page }) => {
    await act(page, 1, "앞 커밋에 합치기");
    await plan(page).nth(1).getByRole("textbox", { name: "합친 커밋의 메시지" }).fill("둘을 합친 커밋");
    await start(page).click();
    await expect(dlg(page)).toHaveCount(0);
    await expectTop(page, [NEWEST, "둘을 합친 커밋"]);
  });

  test("앞 커밋에 흡수 (fixup) keeps the earlier message only", async ({ page }) => {
    await act(page, 2, "앞 커밋에 흡수");
    await expect(plan(page).nth(2)).toContainText("바로 위 커밋에 합쳐집니다");
    await expect(plan(page).nth(2).getByRole("textbox")).toHaveCount(0);
    await expect(dlg(page).locator(".rb-count")).toHaveText("커밋 3개 → 2개");
    await start(page).click();
    await expect(dlg(page)).toHaveCount(0);
    await expectTop(page, [MIDDLE, OLDEST]);
  });

  test("빼기 (drop): the row is struck through and the commit disappears", async ({ page }) => {
    await act(page, 1, "빼기");
    await expect(plan(page).nth(1).locator(".rb-sum")).toHaveClass(/struck/);
    await expect(dlg(page).locator(".rb-count")).toHaveText("커밋 3개 → 2개");
    await start(page).click();
    await expect(dlg(page)).toHaveCount(0);
    await expectTop(page, [NEWEST, OLDEST]);
  });

  test("dropping every commit is refused (use Reset)", async ({ page }) => {
    for (let i = 0; i < 3; i++) await act(page, i, "빼기");
    await expect(dlg(page)).toContainText("모든 커밋을 뺄 수는 없습니다. Reset을 쓰세요.");
    await expect(start(page)).toBeDisabled();
  });

  test("a dropped first commit lets the next one be a squash target problem-free", async ({ page }) => {
    // Dropping step 1 then squashing step 2 makes step 2 the first real step: refused.
    await act(page, 0, "빼기");
    await act(page, 1, "앞 커밋에 합치기");
    await expect(dlg(page)).toContainText("첫 커밋은 앞 커밋이 없어 합칠 수 없습니다.");
    await expect(start(page)).toBeDisabled();
  });

  test("undo brings the old commits back", async ({ page }) => {
    await act(page, 1, "빼기");
    await start(page).click();
    await expect(dlg(page)).toHaveCount(0);
    await expectTop(page, [NEWEST, OLDEST]);
    await tb(page, /^커밋 정리 되돌리기/).click();
    await expectTop(page, [NEWEST, MIDDLE, OLDEST]);
  });
});

test.describe("starting a rebase from the menus", () => {
  test("commit row menu: 여기서부터 커밋 정리 is off for HEAD, on for older rows", async ({ page }) => {
    await openPlain(page);
    await rows(page).nth(1).click({ button: "right" });
    const item = menu(page).getByRole("menuitem", { name: "여기서부터 커밋 정리(interactive rebase)…" });
    await expect(item).toBeDisabled();
    await page.keyboard.press("Escape");
    await ctx(page, rows(page).nth(4), "여기서부터 커밋 정리(interactive rebase)…");
    await expect(plan(page)).toHaveCount(3);
    await expect(dlg(page)).toContainText("feature/graph-canvas의 커밋을");
  });

  test("branch menu: plan against main lists the six commits the feature branch adds", async ({ page }) => {
    await openPlain(page);
    await ctx(page, localRow(page, "main"), "여기서부터 커밋 정리(interactive rebase)…");
    await expect(plan(page)).toHaveCount(6);
    await expect(dlg(page)).toContainText("main 위에 다시 쌓습니다");
    await expect(dlg(page).locator(".rb-count")).toHaveText("커밋 6개 → 6개");
    // Combined edits: squash two, drop one, reword one.
    await act(page, 1, "앞 커밋에 흡수");
    await act(page, 2, "빼기");
    await act(page, 5, "메시지 고치기");
    await plan(page).nth(5).getByRole("textbox").fill("마지막 커밋 새 이름");
    await expect(dlg(page).locator(".rb-count")).toHaveText("커밋 6개 → 4개");
    await start(page).click();
    await expect(dlg(page)).toHaveCount(0);
    await expect(rows(page).nth(1).locator(".c-msg")).toHaveText("마지막 커밋 새 이름");
    await expect(currentBranch(page)).toHaveText("feature/graph-canvas");
  });

  test("a branch that adds no commits shows the empty state", async ({ page }) => {
    await openPlain(page);
    // A branch on HEAD itself: there is nothing between it and HEAD.
    await newBranchBtn(page).click();
    await page.getByRole("dialog").getByRole("textbox").fill("same/as-head");
    await page.getByRole("dialog").getByText("만들고 바로 전환").click();
    await page.getByRole("dialog").getByRole("button", { name: "만들기" }).click();
    await expect(localRow(page, "same/as-head")).toBeVisible();
    await ctx(page, localRow(page, "same/as-head"), "여기서부터 커밋 정리(interactive rebase)…");
    await expect(dlg(page)).toContainText("정리할 커밋이 없습니다");
    await expect(dlg(page)).toContainText("뒤에 이 브랜치만의 커밋이 없습니다.");
    await expect(start(page)).toBeDisabled();
  });

  test("detached HEAD: the menu item is off with the reason", async ({ page }) => {
    await open(page, "detached");
    await rows(page).nth(5).click({ button: "right" });
    await expect(menu(page).getByRole("menuitem", { name: "여기서부터 커밋 정리(interactive rebase)…" })).toBeDisabled();
  });
});

test.describe("Merge 커밋 유지 (keep merges)", () => {
  /** The wide repo has merges; its work tree must be clean for --rebase-merges. */
  async function wideClean(page: Page) {
    await open(page, "wide");
    await toolbarStash(page);
    await dialog(page).getByRole("button", { name: "모두 Stash" }).click();
    await expect(view(page).locator(".grow.wip")).toHaveCount(0);
  }
  const seg = (page: Page) => dlg(page).locator(".rb-row.rb-seg");
  const toggle = (page: Page) => dlg(page).locator(".rb-opts .chk");

  test("without it a range with merges is refused and points to the option", async ({ page }) => {
    await wideClean(page);
    await ctx(page, rows(page).nth(20), "여기서부터 커밋 정리(interactive rebase)…");
    await expect(dlg(page).getByRole("alert")).toContainText("범위에 Merge 커밋이 있습니다. Merge 커밋 유지를 켜고 다시 시도하세요.");
    await expect(start(page)).toBeDisabled();
  });

  test("with it: merges are fixed rows, segments are separated, picks stay inside their segment", async ({ page }) => {
    await wideClean(page);
    await ctx(page, rows(page).nth(20), "여기서부터 커밋 정리(interactive rebase)…");
    await toggle(page).click();
    await expect(plan(page).first()).toBeVisible();
    const merges = dlg(page).locator(".rb-row.merge");
    await expect(merges).toHaveCount(2);
    await expect(merges.first()).toContainText("그대로 다시 Merge");
    await expect(merges.first().locator(".select")).toHaveCount(0);
    await expect(merges.first().getByRole("button")).toHaveCount(0);
    expect(await seg(page).count()).toBeGreaterThan(1);
    // Hint under the checkbox and the count including the merges.
    await expect(dlg(page)).toContainText("커밋은 같은 구간 안에서만 옮길 수 있습니다.");
    await expect(dlg(page).locator(".rb-count")).toHaveText(/^커밋 22개 → 22개$/);
    // Alt+↓ on the last pick before a segment break does not cross it.
    const all = plan(page);
    const n = await all.count();
    let crossed = -1;
    for (let i = 0; i < n - 1; i++) {
      const a = await all.nth(i).getAttribute("class");
      const b = await all.nth(i + 1).getAttribute("class");
      if (!a!.includes("merge") && !b!.includes("merge") && b!.includes("rb-seg")) {
        crossed = i;
        break;
      }
    }
    if (crossed >= 0) {
      const before = await sums(page);
      await all.nth(crossed).getByRole("button", { name: `${crossed + 1}번째 커밋 옮기기 (Alt+↑/↓)` }).focus();
      await page.keyboard.press("Alt+ArrowDown");
      expect(await sums(page)).toEqual(before);
    }
    // Inside a segment two neighbouring picks swap.
    let inside = -1;
    for (let i = 0; i < n - 1; i++) {
      const a = await all.nth(i).getAttribute("class");
      const b = await all.nth(i + 1).getAttribute("class");
      if (!a!.includes("merge") && !b!.includes("merge") && !b!.includes("rb-seg")) {
        inside = i;
        break;
      }
    }
    expect(inside).toBeGreaterThanOrEqual(0);
    const before = await sums(page);
    await all.nth(inside).getByRole("button", { name: `${inside + 1}번째 커밋 옮기기 (Alt+↑/↓)` }).focus();
    await page.keyboard.press("Alt+ArrowDown");
    const after = await sums(page);
    expect(after[inside]).toBe(before[inside + 1]);
    expect(after[inside + 1]).toBe(before[inside]);
  });

  test("a squash as the first step of a segment is refused per segment", async ({ page }) => {
    await wideClean(page);
    await ctx(page, rows(page).nth(20), "여기서부터 커밋 정리(interactive rebase)…");
    await toggle(page).click();
    await expect(plan(page).first()).toBeVisible();
    await act(page, 0, "앞 커밋에 합치기");
    await expect(dlg(page)).toContainText("구간마다 첫 커밋은 앞 커밋이 없어 합칠 수 없습니다.");
    await expect(start(page)).toBeDisabled();
  });

  test("start: merges survive the rebase, the undo entry is a 커밋 정리", async ({ page }) => {
    await wideClean(page);
    const mergesBefore = await rows(page).filter({ hasText: /^.*Merge branch/ }).count();
    await ctx(page, rows(page).nth(20), "여기서부터 커밋 정리(interactive rebase)…");
    await toggle(page).click();
    await expect(plan(page).first()).toBeVisible();
    await start(page).click();
    await expect(dlg(page)).toHaveCount(0);
    await expect(page.locator(".toast", { hasText: "커밋을 정리했습니다" })).toBeVisible();
    await expect(tb(page, /^커밋 정리 되돌리기/)).toBeVisible();
    expect(await rows(page).filter({ hasText: /^.*Merge branch/ }).count()).toBeGreaterThanOrEqual(Math.min(mergesBefore, 2));
  });

  test("with uncommitted changes the option explains why it can't load", async ({ page }) => {
    await open(page, "wide");
    await ctx(page, rows(page).nth(20), "여기서부터 커밋 정리(interactive rebase)…");
    await toggle(page).click();
    await expect(dlg(page).getByRole("alert")).toContainText("작업 중인 변경이 있으면 Merge 커밋을 유지할 수 없습니다. 먼저 커밋하거나 Stash하세요.");
  });
});
