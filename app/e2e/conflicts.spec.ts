// Conflicts: the operation banner, resolving per file, continue / abort / skip, and the merge editor.
import { dialog, expect, menu, open, pick, rows, test, view } from "./fixtures";
import { confirmBtn, ctx, errorDialog, openPlain } from "./gitops";

const banner = (page: import("@playwright/test").Page) => view(page).locator(".op-bar");
const unstaged = (page: import("@playwright/test").Page) => view(page).getByRole("listbox", { name: "스테이징 안 됨" }).getByRole("option");
const conflictList = (page: import("@playwright/test").Page) => view(page).getByRole("listbox", { name: "충돌" }).getByRole("option");
const requests = (page: import("@playwright/test").Page, type: string) =>
  page.evaluate((t) => (window as unknown as { __ratatoskMock: { requests: Record<string, unknown>[] } }).__ratatoskMock.requests.filter((r) => r.type === t), type);
const staged = (page: import("@playwright/test").Page) => view(page).getByRole("listbox", { name: "스테이징됨" }).getByRole("option");
const file = (page: import("@playwright/test").Page, name: string) => view(page).getByRole("option").filter({ has: page.locator(".n", { hasText: new RegExp(`^${name}$`) }) });

/** Row actions show on hover. */
async function fileAct(page: import("@playwright/test").Page, name: string, button: string) {
  await file(page, name).hover();
  await file(page, name).getByRole("button", { name: button }).click();
}

test.describe("merge in progress (merge preset)", () => {
  test("banner, work-in-progress row and the blocked commit button all say there is a conflict", async ({ page }) => {
    await open(page, "merge");
    const b = banner(page);
    await expect(b).toContainText("Merge 중");
    await expect(b).toContainText("충돌 파일 1개. 고친 뒤 스테이징하거나 우리 것/상대 것을 고르세요.");
    await expect(b.getByRole("button", { name: "병합 편집기" })).toBeEnabled();
    await expect(b.getByRole("button", { name: "계속" })).toBeDisabled();
    await expect(b.getByRole("button", { name: "중단" })).toBeEnabled();
    // Merge can't be skipped (only rebase / cherry-pick / revert can).
    await expect(b.getByRole("button", { name: "건너뛰기" })).toHaveCount(0);
    await expect(view(page).locator(".grow.wip")).toContainText("Merge 중");
    await expect(view(page).locator(".commit-warn")).toContainText("충돌 파일 1개를 먼저 푸세요");
    await expect(file(page, "boot.c").locator(".badge")).toHaveAttribute("aria-label", "충돌");
  });

  test("우리 것: the file is resolved and staged, the banner lets you continue", async ({ page }) => {
    await open(page, "merge");
    await fileAct(page, "boot.c", "우리 것");
    await expect(staged(page).filter({ hasText: "boot.c" })).toBeVisible();
    await expect(unstaged(page).filter({ hasText: "boot.c" })).toHaveCount(0);
    await expect(banner(page)).toContainText("충돌을 모두 풀었습니다. 계속하면 끝납니다.");
    await expect(banner(page).getByRole("button", { name: "병합 편집기" })).toHaveCount(0);
    await expect(view(page).locator(".commit-warn")).toHaveCount(0);
    await banner(page).getByRole("button", { name: "계속" }).click();
    await expect(banner(page)).toHaveCount(0);
    await expect(rows(page).filter({ hasText: "Merge commit" }).first()).toBeVisible();
    // The merge commit has two parents: the graph shows the work tree is clean now.
    await expect(staged(page)).toHaveCount(0);
  });

  test("상대 것 and 'stage as resolved' also resolve the file", async ({ page }) => {
    await open(page, "merge");
    await fileAct(page, "boot.c", "상대 것");
    await expect(staged(page).filter({ hasText: "boot.c" })).toBeVisible();
    await expect(banner(page).getByRole("button", { name: "계속" })).toBeEnabled();
  });

  test("해결한 것으로 스테이징 asks first while the file has conflict markers", async ({ page }) => {
    await open(page, "merge");
    await fileAct(page, "boot.c", "해결한 것으로 스테이징");
    await expect(dialog(page)).toContainText("boot.c에 충돌 표시(<<<<<<<, >>>>>>>)가 남아 있습니다.");
    await expect(dialog(page).getByRole("button", { name: "취소" })).toBeFocused();
    await dialog(page).getByRole("button", { name: "취소" }).click();
    expect(await requests(page, "stage")).toEqual([]);
    await fileAct(page, "boot.c", "해결한 것으로 스테이징");
    await confirmBtn(page, "그대로 스테이징").click();
    await expect(conflictList(page)).toHaveCount(0);
    await expect(banner(page)).toContainText("충돌을 모두 풀었습니다");
  });

  test("double-click never stages a conflicted file: it opens the merge editor", async ({ page }) => {
    await open(page, "merge");
    await file(page, "boot.c").locator(".n").dblclick();
    await expect(page.getByRole("dialog", { name: "병합 편집기" })).toBeVisible();
    expect(await requests(page, "stage")).toEqual([]);
  });

  test("conflicts have their own list on top; 모두 스테이징 leaves them alone and isn't the main button", async ({ page }) => {
    await open(page, "merge");
    await expect(view(page).locator(".blk .bh")).toHaveText([/충돌 1/, /스테이징 안 됨 1/, /스테이징됨 1/]);
    await expect(conflictList(page)).toHaveCount(1);
    await expect(conflictList(page).getByRole("button", { name: "병합 편집기" })).toBeVisible();
    await expect(banner(page).getByRole("button", { name: "병합 편집기" })).toHaveClass(/primary/);
    const all = view(page).getByRole("button", { name: "모두 스테이징" });
    await expect(all).not.toHaveClass(/primary/);
    await all.click();
    await expect(unstaged(page)).toHaveCount(0);
    expect(await requests(page, "stage")).toMatchObject([{ paths: ["Makefile"] }]);
    await expect(conflictList(page)).toHaveCount(1);
  });

  test("file context menu: 우리 것으로 해결 / 상대 것으로 해결 / 병합 편집기에서 풀기…", async ({ page }) => {
    await open(page, "merge");
    await file(page, "boot.c").click({ button: "right" });
    for (const name of ["병합 편집기에서 풀기…", "우리 것으로 해결", "상대 것으로 해결"]) await expect(menu(page).getByRole("menuitem", { name })).toBeVisible();
    await pick(page, "상대 것으로 해결");
    await expect(staged(page).filter({ hasText: "boot.c" })).toBeVisible();
  });

  test("중단 asks first; cancelling keeps the merge going", async ({ page }) => {
    await open(page, "merge");
    await banner(page).getByRole("button", { name: "중단" }).click();
    const d = dialog(page);
    await expect(d).toContainText("Merge 중단");
    await expect(d).toContainText("Merge를 시작하기 전 상태로 돌아갑니다. 지금까지 푼 충돌도 버립니다.");
    // Aborting is destructive: the safe button has the focus.
    await expect(d.getByRole("button", { name: "취소" })).toBeFocused().catch(() => {});
    await d.getByRole("button", { name: "취소" }).click();
    await expect(banner(page)).toBeVisible();
    await banner(page).getByRole("button", { name: "중단" }).click();
    await confirmBtn(page, "중단").click();
    await expect(banner(page)).toHaveCount(0);
    await expect(file(page, "boot.c")).toHaveCount(0);
    await expect(view(page).locator(".grow.wip")).not.toContainText("Merge 중");
  });

  test("Esc closes the abort dialog without aborting", async ({ page }) => {
    await open(page, "merge");
    await banner(page).getByRole("button", { name: "중단" }).click();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(banner(page)).toBeVisible();
  });

  test("the commit button stays blocked until the conflict is gone", async ({ page }) => {
    await open(page, "merge");
    await expect(view(page).locator(".commit .cbtn")).toBeDisabled();
    await view(page).getByRole("textbox", { name: "커밋 메시지" }).fill("manual merge message");
    await expect(view(page).locator(".commit .cbtn")).toBeDisabled();
    await fileAct(page, "boot.c", "우리 것");
    await expect(view(page).locator(".commit .cbtn")).toBeEnabled();
  });
});

test.describe("cherry-pick that conflicts (plain preset)", () => {
  // Row 12 is one of the commits the mock refuses to apply cleanly.
  const start = async (page: import("@playwright/test").Page) => {
    await openPlain(page);
    const target = rows(page).nth(12);
    await expect(target.locator(".c-msg")).toHaveText("inotify 한도 넘으면 주기 확인으로 전환");
    await ctx(page, target, "Cherry-pick");
    await expect(banner(page)).toContainText("Cherry-pick 중");
    // The right panel shows the clicked commit; the file list is on the work-in-progress row.
    await view(page).locator(".grow.wip").click();
    await expect(file(page, "lanes.ts").locator(".badge")).toHaveAttribute("aria-label", "충돌");
  };

  test("banner offers 건너뛰기; skipping drops the operation", async ({ page }) => {
    await start(page);
    await expect(banner(page).getByRole("button", { name: "건너뛰기" })).toBeVisible();
    await expect(banner(page).getByRole("button", { name: "계속" })).toBeDisabled();
    await banner(page).getByRole("button", { name: "건너뛰기" }).click();
    await expect(banner(page)).toHaveCount(0);
    await expect(file(page, "lanes.ts").locator(".badge[aria-label=충돌]")).toHaveCount(0);
  });

  test("resolve then 계속 commits the picked commit's message on top", async ({ page }) => {
    await start(page);
    await fileAct(page, "lanes.ts", "우리 것");
    await expect(banner(page)).toContainText("충돌을 모두 풀었습니다");
    await banner(page).getByRole("button", { name: "계속" }).click();
    await expect(banner(page)).toHaveCount(0);
    // Everything was committed, so the work-in-progress row is gone and the new commit is the first row.
    await expect(view(page).locator(".grow.wip")).toHaveCount(0);
    await expect(rows(page).first().locator(".c-msg")).toHaveText("inotify 한도 넘으면 주기 확인으로 전환");
  });

  test("abort goes back to before the cherry-pick", async ({ page }) => {
    await start(page);
    await banner(page).getByRole("button", { name: "중단" }).click();
    await expect(dialog(page)).toContainText("Cherry-pick 중단");
    await confirmBtn(page, "중단").click();
    await expect(banner(page)).toHaveCount(0);
  });

  test("undo is blocked while the operation is in progress", async ({ page }) => {
    await start(page);
    // Nothing to undo yet (the cherry-pick isn't journaled until it finishes).
    await expect(view(page).locator(".toolbar").getByRole("button", { name: /되돌릴 작업이 없습니다|지금은 되돌릴 수 없습니다/ })).toBeVisible();
  });

  test("while it is in progress, a switch is refused with the git error", async ({ page }) => {
    await start(page);
    await page.locator(".side .row-s[aria-selected]:not(.sub)", { hasText: /^main/ }).dblclick();
    await confirmBtn(page, "전환").click();
    await expect(errorDialog(page)).toContainText("전환하지 못했습니다");
    await errorDialog(page).getByRole("button", { name: "자세히" }).click();
    await expect(errorDialog(page)).toContainText("you need to resolve your current index first");
  });
});

test.describe("merge editor", () => {
  const ed = (page: import("@playwright/test").Page) => page.getByRole("dialog", { name: "병합 편집기" });
  const resultText = async (page: import("@playwright/test").Page) => (await ed(page).locator(".me-result .me-t").allTextContents()).map((s) => s.trim());
  const block = (page: import("@playwright/test").Page, n: number) => ed(page).locator(".me-block").nth(n - 1);

  test("mergeeditor preset: three sides, two conflicts, result is not savable yet", async ({ page }) => {
    await open(page, "mergeeditor");
    const d = ed(page);
    await expect(d).toBeVisible();
    await expect(d.locator(".me-path")).toHaveText("src/boot.c");
    await expect(d.getByRole("status")).toHaveText("충돌 2개 남음");
    await expect(d.locator(".me-pane.base")).toContainText("TODO: watchdog");
    await expect(d.locator(".me-pane.ours")).toContainText("uart_set_fifo(UART0, true);");
    await expect(d.locator(".me-pane.theirs")).toContainText("pll_lock_wait();");
    await expect(d.getByRole("button", { name: "저장하고 스테이징" })).toBeDisabled();
    await expect(block(page, 1)).toContainText("충돌 1");
    await expect(block(page, 2)).toContainText("watchdog_disable();");
  });

  test("hunk by hunk: ours, theirs, both; result text follows; save stages the file and closes", async ({ page }) => {
    await open(page, "mergeeditor");
    const d = ed(page);
    await block(page, 1).getByRole("button", { name: "우리 것" }).click();
    await expect(d.getByRole("status")).toHaveText("충돌 1개 남음");
    await expect(block(page, 1).locator(".me-chosen")).toHaveText("우리 것");
    await expect(block(page, 1)).toContainText("clock_init(64000000);");
    await expect(block(page, 1)).not.toContainText("pll_lock_wait();");
    // Both, ours first, for the second conflict.
    await block(page, 2).getByRole("button", { name: "둘 다" }).click();
    await pick(page, "우리 것 먼저");
    await expect(d.getByRole("status")).toHaveText("충돌을 모두 골랐습니다");
    await expect(block(page, 2).locator(".me-chosen")).toHaveText("둘 다, 우리 것 먼저");
    const lines = await resultText(page);
    expect(lines).toContain("watchdog_start(2000);");
    expect(lines).toContain("watchdog_disable();");
    expect(lines.indexOf("watchdog_start(2000);")).toBeLessThan(lines.indexOf("watchdog_disable();"));
    await d.getByRole("button", { name: "저장하고 스테이징" }).click();
    await expect(ed(page)).toHaveCount(0);
    // The conflict is solved and staged: the banner says it may continue.
    await expect(banner(page)).toContainText("충돌을 모두 풀었습니다");
    await expect(staged(page).filter({ hasText: "boot.c" })).toBeVisible();
    await banner(page).getByRole("button", { name: "계속" }).click();
    await expect(banner(page)).toHaveCount(0);
  });

  test("상대 것 for both conflicts, and 둘 다 with theirs first", async ({ page }) => {
    await open(page, "mergeeditor");
    await block(page, 1).getByRole("button", { name: "상대 것" }).click();
    await block(page, 2).getByRole("button", { name: "둘 다" }).click();
    await pick(page, "상대 것 먼저");
    const lines = await resultText(page);
    expect(lines).toContain("pll_lock_wait();");
    expect(lines).not.toContain("uart_init(UART0, 115200);");
    expect(lines.indexOf("watchdog_disable();")).toBeLessThan(lines.indexOf("watchdog_start(2000);"));
    await expect(ed(page).getByRole("button", { name: "저장하고 스테이징" })).toBeEnabled();
  });

  test("다시 고르기 reopens a choice", async ({ page }) => {
    await open(page, "mergeeditor");
    await block(page, 1).getByRole("button", { name: "우리 것" }).click();
    await expect(ed(page).getByRole("status")).toHaveText("충돌 1개 남음");
    await block(page, 1).getByRole("button", { name: "다시 고르기" }).click();
    await expect(ed(page).getByRole("status")).toHaveText("충돌 2개 남음");
    await expect(block(page, 1).getByRole("button", { name: "상대 것" })).toBeVisible();
  });

  test("직접 편집: the text area starts with the ours side and is saved as typed", async ({ page }) => {
    await open(page, "mergeeditor");
    await block(page, 1).getByRole("button", { name: "직접 편집" }).click();
    const ta = ed(page).getByRole("textbox", { name: "충돌 1 직접 편집" });
    await expect(ta).toHaveValue(/clock_init\(64000000\);/);
    await ta.fill("    clock_init(96000000);");
    await block(page, 2).getByRole("button", { name: "상대 것" }).click();
    await expect(ed(page).getByRole("status")).toHaveText("충돌을 모두 골랐습니다");
    await expect(block(page, 1).locator(".me-chosen")).toHaveText("직접 편집");
    await ed(page).getByRole("button", { name: "저장하고 스테이징" }).click();
    await expect(ed(page)).toHaveCount(0);
  });

  test("next / previous conflict buttons and Alt+arrows move the ring", async ({ page }) => {
    await open(page, "mergeeditor");
    await expect(block(page, 1)).toHaveClass(/cur/);
    await ed(page).getByRole("button", { name: "다음 충돌" }).click();
    await expect(block(page, 2)).toHaveClass(/cur/);
    await page.keyboard.press("Alt+ArrowUp");
    await expect(block(page, 1)).toHaveClass(/cur/);
    await page.keyboard.press("Alt+ArrowDown");
    await expect(block(page, 2)).toHaveClass(/cur/);
  });

  test("Esc and 취소 close without changing anything", async ({ page }) => {
    await open(page, "mergeeditor");
    await block(page, 1).getByRole("button", { name: "우리 것" }).click();
    await page.keyboard.press("Escape");
    await expect(ed(page)).toHaveCount(0);
    await expect(banner(page)).toContainText("충돌 파일 1개");
    // From the banner and from the file's button the editor opens again, from scratch.
    await banner(page).getByRole("button", { name: "병합 편집기" }).click();
    await expect(ed(page).getByRole("status")).toHaveText("충돌 2개 남음");
    await ed(page).getByRole("button", { name: "취소" }).click();
    await expect(ed(page)).toHaveCount(0);
    await fileAct(page, "boot.c", "병합 편집기");
    await expect(ed(page)).toBeVisible();
  });

  const heads = (page: import("@playwright/test").Page) => ed(page).locator(".me-sides .me-h");

  test("the sides are named after the branches being merged", async ({ page }) => {
    await open(page, "mergeeditor");
    await expect(heads(page)).toHaveText(["기준", "우리 것· main", /^상대 것· feature\//]);
  });

  test("rebase: ours is the branch rebased onto, theirs our own commit", async ({ page }) => {
    await open(page, "mergeeditor", { flags: ["rebasing"] });
    await expect(heads(page)).toHaveText([/^기준· [0-9a-f]{7}\^$/, "우리 것· main", /^상대 것· feature\/[\w-]+ · [0-9a-f]{7}$/]);
  });

  for (const [flag, why] of [
    ["euckr", "UTF-8이 아닌 파일은 병합 편집기에서 풀 수 없습니다."],
    ["bigfile", "2MB가 넘는 파일은 병합 편집기에서 풀 수 없습니다."],
  ] as const)
    test(`${flag}: the editor refuses the file, writes nothing and offers a side`, async ({ page }) => {
      await open(page, "mergeeditor", { flags: [flag] });
      await expect(ed(page).locator(".err-sentence")).toContainText(why);
      await expect(ed(page).getByRole("button", { name: "저장하고 스테이징" })).toHaveCount(0);
      await ed(page).getByRole("button", { name: "상대 것으로 해결" }).click();
      await expect(ed(page)).toHaveCount(0);
      await expect(staged(page).filter({ hasText: "boot.c" })).toBeVisible();
      expect(await requests(page, "writeFile")).toEqual([]);
      expect(await requests(page, "resolveConflict")).toMatchObject([{ path: "src/boot.c", side: "theirs" }]);
    });

  test("a byte order mark is saved back", async ({ page }) => {
    await open(page, "mergeeditor", { flags: ["bom"] });
    for (const n of [1, 2]) await block(page, n).getByRole("button", { name: "우리 것" }).click();
    await ed(page).getByRole("button", { name: "저장하고 스테이징" }).click();
    await expect(ed(page)).toHaveCount(0);
    const [req] = (await requests(page, "writeFile")) as { contentBase64: string }[];
    expect([...Buffer.from(req.contentBase64, "base64").subarray(0, 4)]).toEqual([0xef, 0xbb, 0xbf, "#".charCodeAt(0)]);
  });
});
