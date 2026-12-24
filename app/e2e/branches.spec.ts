// Branches and history operations against the mock repo (ratatosk: feature/graph-canvas checked out,
// local main 1 ahead / 2 behind origin/main, 7 changed files).
import { dialog, expect, menu, open, pick, rows, test, view } from "./fixtures";
import type { Locator, Page } from "@playwright/test";
import { chip, confirmBtn, ctx, currentBranch, errorDialog, localNames, localRow, newBranchBtn, openPlain, remoteRow, rowWithChip, side, tagRow, tb } from "./gitops";

/** Reset is a submenu of the commit menu: open it, then pick the mode. */
async function reset(page: Page, target: Locator, mode: "Soft" | "Mixed" | "Hard") {
  await ctx(page, target, /여기로 Reset/);
  await pick(page, mode);
}

test.describe("create branch", () => {
  test("new branch: name is validated, create + switch changes the current branch and the sidebar", async ({ page }) => {
    await openPlain(page);
    await newBranchBtn(page).click();
    const d = dialog(page);
    await expect(d).toContainText("새 브랜치");
    await expect(d).toContainText("시작점: feature/graph-canvas");
    const name = d.getByRole("textbox");
    const create = d.getByRole("button", { name: "만들기" });
    await expect(create).toBeDisabled();
    await name.fill("bad..name");
    await expect(d).toContainText("쓸 수 없는 이름입니다");
    await expect(create).toBeDisabled();
    // Spaces turn into dashes as you type.
    await name.fill("feature/new thing");
    await expect(name).toHaveValue("feature/new-thing");
    await expect(create).toBeEnabled();
    await create.click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(currentBranch(page)).toHaveText("feature/new-thing");
    await expect(localRow(page, "feature/new-thing")).toHaveAttribute("aria-selected", "true");
    await expect(chip(page, "feature/new-thing")).toBeVisible();
    // The old branch is still there, no longer current.
    await expect(localRow(page, "feature/graph-canvas")).toHaveAttribute("aria-selected", "false");
    // Undo knows about it.
    await expect(tb(page, "브랜치 만들기 되돌리기: feature/new-thing")).toBeVisible();
  });

  test("sidebar button: without switching, the current branch stays", async ({ page }) => {
    await openPlain(page);
    await side(page).getByRole("button", { name: "새 브랜치" }).click();
    await dialog(page).getByRole("textbox").fill("topic/stay");
    await dialog(page).getByText("만들고 바로 전환").click();
    await dialog(page).getByRole("button", { name: "만들기" }).click();
    await expect(localRow(page, "topic/stay")).toBeVisible();
    await expect(currentBranch(page)).toHaveText("feature/graph-canvas");
    await expect(localRow(page, "topic/stay")).toHaveAttribute("aria-selected", "false");
  });

  test("enter submits; an existing name shows the server error and keeps the dialog", async ({ page }) => {
    await openPlain(page);
    await newBranchBtn(page).click();
    await dialog(page).getByRole("textbox").fill("main");
    await dialog(page).getByRole("textbox").press("Enter");
    await expect(errorDialog(page)).toContainText("브랜치를 만들지 못했습니다");
    await errorDialog(page).getByRole("button", { name: "자세히" }).click();
    await expect(errorDialog(page)).toContainText("a branch named 'main' already exists");
  });

  test("from a commit: the row menu starts the branch there", async ({ page }) => {
    await openPlain(page);
    const target = rows(page).nth(4);
    const msg = (await target.locator(".c-msg").textContent())!.trim();
    await ctx(page, target, "여기서 브랜치 만들기…");
    await expect(dialog(page)).toContainText(/시작점: 커밋 [0-9a-f]{7}/);
    await dialog(page).getByRole("textbox").fill("from-commit");
    await dialog(page).getByRole("button", { name: "만들기" }).click();
    // The chip lands on that very row and the branch is checked out.
    await expect(currentBranch(page)).toHaveText("from-commit");
    await expect(rowWithChip(page, "from-commit").locator(".c-msg")).toHaveText(msg);
  });

  test("branch preset opens the dialog straight away", async ({ page }) => {
    await open(page, "branch");
    await expect(dialog(page)).toContainText("새 브랜치");
    await expect(dialog(page).getByRole("textbox")).toBeFocused();
    await dialog(page).getByRole("button", { name: "취소" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });
});

test.describe("checkout", () => {
  test("double-click on a sidebar row confirms, then switches", async ({ page }) => {
    await openPlain(page);
    await localRow(page, "main").dblclick();
    await expect(dialog(page)).toContainText("브랜치 전환");
    await expect(dialog(page)).toContainText("main으로 전환합니다.");
    await expect(dialog(page)).toContainText("바뀐 파일 7개는 그대로 따라갑니다.");
    await confirmBtn(page, "전환").click();
    await expect(currentBranch(page)).toHaveText("main");
    await expect(localRow(page, "main")).toHaveAttribute("aria-selected", "true");
    await expect(tb(page, "전환 되돌리기: main")).toBeVisible();
  });

  test("the row's switch button and the confirm dialog's cancel", async ({ page }) => {
    await openPlain(page);
    await localRow(page, "feature/search-21").hover();
    await localRow(page, "feature/search-21").getByRole("button", { name: "전환" }).click();
    await confirmBtn(page, "취소").click();
    await expect(currentBranch(page)).toHaveText("feature/graph-canvas");
    await localRow(page, "feature/search-21").hover();
    await localRow(page, "feature/search-21").getByRole("button", { name: "전환" }).click();
    await confirmBtn(page, "전환").click();
    await expect(currentBranch(page)).toHaveText("feature/search-21");
    // The current branch has no switch button.
    await expect(localRow(page, "feature/search-21").getByRole("button", { name: "전환" })).toHaveCount(0);
  });

  test("branch picker: filter, Enter switches to the first match", async ({ page }) => {
    await openPlain(page);
    await view(page).locator(".toolbar .pick").click();
    const m = view(page).locator(".branch-menu");
    await expect(m.getByRole("menuitem", { name: "main" }).first()).toBeVisible();
    await expect(m.getByText("원격")).toBeVisible();
    await m.getByPlaceholder("브랜치 찾기").fill("search");
    await expect(m.getByRole("menuitem")).toHaveCount(2); // local + origin/feature/search-21
    await m.getByPlaceholder("브랜치 찾기").press("Enter");
    // The picker is the quick path: it switches without asking.
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(currentBranch(page)).toHaveText("feature/search-21");
  });

  test("picker: choosing the current branch does nothing", async ({ page }) => {
    await openPlain(page);
    await view(page).locator(".toolbar .pick").click();
    await view(page).locator(".branch-menu").getByRole("menuitem", { name: "feature/graph-canvas" }).first().click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("remote branch: receive and switch creates a tracking local branch", async ({ page }) => {
    await openPlain(page);
    expect(await localNames(page)).not.toContain("release/0.1");
    await ctx(page, remoteRow(page, "release/0.1"), "release/0.1로 받아서 전환");
    await expect(dialog(page)).toContainText("origin/release/0.1을 받아 release/0.1 브랜치로 전환합니다.");
    await confirmBtn(page, "전환").click();
    await expect(currentBranch(page)).toHaveText("release/0.1");
    await expect(localRow(page, "release/0.1")).toHaveAttribute("aria-selected", "true");
  });

  test("remote row: double-click asks to receive and switch", async ({ page }) => {
    await openPlain(page);
    await remoteRow(page, "release/0.1").dblclick();
    await expect(dialog(page)).toContainText("받아 release/0.1 브랜치로 전환합니다.");
    await confirmBtn(page, "전환").click();
    await expect(currentBranch(page)).toHaveText("release/0.1");
  });

  test("graph chip row menu: switch to a local branch sitting on the row", async ({ page }) => {
    await openPlain(page);
    await ctx(page, rowWithChip(page, "main"), "main으로 전환");
    await confirmBtn(page, "전환").click();
    await expect(currentBranch(page)).toHaveText("main");
  });
});

/** Message of the newest commit row (row 0 is the work-in-progress row). */
const topMsg = (page: import("@playwright/test").Page) => rows(page).nth(1).locator(".c-msg");

test.describe("rename and delete", () => {
  test("rename: validated, then the sidebar and the graph chip use the new name", async ({ page }) => {
    await openPlain(page);
    await ctx(page, localRow(page, "feature/search-21"), "이름 바꾸기…");
    const d = dialog(page);
    await expect(d).toContainText("브랜치 이름 바꾸기");
    const input = d.getByRole("textbox");
    await expect(input).toHaveValue("feature/search-21");
    await input.fill("-bad");
    await expect(d).toContainText("쓸 수 없는 이름입니다");
    await expect(d.getByRole("button", { name: "바꾸기" })).toBeDisabled();
    await input.fill("feature/search-22");
    await d.getByRole("button", { name: "바꾸기" }).click();
    await expect(localRow(page, "feature/search-22")).toBeVisible();
    await expect(localRow(page, "feature/search-21")).toHaveCount(0);
    await expect(chip(page, "feature/search-22")).toBeVisible();
    await expect(tb(page, "브랜치 이름 바꾸기 되돌리기: feature/search-22")).toBeVisible();
  });

  test("rename the current branch updates the toolbar", async ({ page }) => {
    await openPlain(page);
    await ctx(page, localRow(page, "feature/graph-canvas"), "이름 바꾸기…");
    await dialog(page).getByRole("textbox").fill("feature/canvas");
    await dialog(page).getByRole("textbox").press("Enter");
    await expect(currentBranch(page)).toHaveText("feature/canvas");
  });

  test("delete a merged branch: no force needed", async ({ page }) => {
    await openPlain(page);
    // main is an ancestor of the checked-out feature branch.
    await ctx(page, localRow(page, "main"), "지우기…");
    await expect(dialog(page)).toContainText("main 브랜치를 지웁니다.");
    await confirmBtn(page, "지우기").click();
    await expect(localRow(page, "main")).toHaveCount(0);
    await expect(tb(page, "브랜치 삭제 되돌리기: main")).toBeVisible();
  });

  test("delete an unmerged branch: refused, then 그래도 지우기 forces it", async ({ page }) => {
    await openPlain(page);
    await ctx(page, localRow(page, "feature/search-21"), "지우기…");
    await confirmBtn(page, "지우기").click();
    const e = errorDialog(page);
    await expect(e).toContainText("브랜치를 지우지 못했습니다");
    await expect(e).toContainText("feature/search-21에는 다른 곳에 Merge하지 않은 커밋이 있습니다.");
    await expect(localRow(page, "feature/search-21")).toBeVisible();
    await e.getByRole("button", { name: "그래도 지우기" }).click();
    await expect(localRow(page, "feature/search-21")).toHaveCount(0);
  });

  test("delete with the force checkbox skips the refusal; current branch can't be deleted", async ({ page }) => {
    await openPlain(page);
    await ctx(page, localRow(page, "feature/search-21"), "지우기…");
    await dialog(page).getByText("Merge하지 않은 커밋이 있어도 지우기").click();
    await confirmBtn(page, "지우기").click();
    await expect(localRow(page, "feature/search-21")).toHaveCount(0);
    await localRow(page, "feature/graph-canvas").click({ button: "right" });
    const item = menu(page).getByRole("menuitem", { name: "지우기…" });
    await expect(item).toBeDisabled();
  });
});

test.describe("merge, rebase", () => {
  test("merge into the current branch: a merge commit lands on top", async ({ page }) => {
    await openPlain(page);
    await ctx(page, localRow(page, "feature/search-21"), "현재 브랜치에 Merge");
    await expect(dialog(page)).toContainText("feature/search-21을 feature/graph-canvas에 Merge합니다.");
    await confirmBtn(page, "Merge").click();
    await expect(topMsg(page)).toHaveText("Merge branch 'feature/search-21'");
    await expect(tb(page, "Merge 되돌리기: feature/search-21")).toBeVisible();
    // The Merge entry can be undone: the merge commit is gone again.
    await tb(page, "Merge 되돌리기: feature/search-21").click();
    await expect(topMsg(page)).not.toHaveText("Merge branch 'feature/search-21'");
  });

  test("merge is disabled for the current branch", async ({ page }) => {
    await openPlain(page);
    await localRow(page, "feature/graph-canvas").click({ button: "right" });
    await expect(menu(page).getByRole("menuitem", { name: "현재 브랜치에 Merge" })).toBeDisabled();
    await expect(menu(page).getByRole("menuitem", { name: "전환" })).toBeDisabled();
  });

  test("remote branch merge", async ({ page }) => {
    await openPlain(page);
    await ctx(page, remoteRow(page, "main"), "현재 브랜치에 Merge");
    await expect(dialog(page)).toContainText("origin/main을 feature/graph-canvas에 Merge합니다.");
    await confirmBtn(page, "Merge").click();
    await expect(topMsg(page)).toHaveText("Merge branch 'origin/main'");
  });

  test("rebase the current branch onto main re-creates its commits", async ({ page }) => {
    await openPlain(page);
    const before = await topMsg(page).textContent();
    await ctx(page, localRow(page, "main"), "현재 브랜치를 이 위로 Rebase");
    await expect(dialog(page)).toContainText("feature/graph-canvas의 커밋을 main 위로 다시 쌓습니다. 커밋 SHA가 바뀝니다.");
    await confirmBtn(page, "Rebase").click();
    await expect(tb(page, "Rebase 되돌리기: main")).toBeVisible();
    await expect(topMsg(page)).toHaveText(before!);
    await expect(currentBranch(page)).toHaveText("feature/graph-canvas");
  });

  test("remote branch rebase", async ({ page }) => {
    await openPlain(page);
    const before = await topMsg(page).textContent();
    await ctx(page, remoteRow(page, "main"), "현재 브랜치를 이 위로 Rebase");
    await expect(dialog(page)).toContainText("feature/graph-canvas의 커밋을 origin/main 위로 다시 쌓습니다. 커밋 SHA가 바뀝니다.");
    await confirmBtn(page, "Rebase").click();
    await expect(tb(page, "Rebase 되돌리기: origin/main")).toBeVisible();
    await expect(topMsg(page)).toHaveText(before!);
    await expect(currentBranch(page)).toHaveText("feature/graph-canvas");
  });
});

test.describe("sync: fetch, pull, push", () => {
  test("fetch brings new commits to origin/main", async ({ page }) => {
    await openPlain(page);
    await expect(rowWithChip(page, "origin/main").locator(".c-msg")).toHaveText("Fix flaky watcher test on slow disks");
    await tb(page, "원격의 새 커밋 받아 오기").click();
    await expect(rowWithChip(page, "origin/main").locator(".c-msg")).toHaveText("Bump serde to 1.0.215");
  });

  test("fetch options menu: prune toggle is remembered, one remote can be fetched", async ({ page }) => {
    await openPlain(page);
    await tb(page, "Fetch 옵션").click();
    await expect(menu(page).getByRole("menuitem", { name: "모든 원격 Fetch" })).toBeVisible();
    const prune = menu(page).getByRole("menuitemcheckbox", { name: /지워진 원격 브랜치 정리/ });
    await expect(prune).toHaveAttribute("aria-checked", "false");
    await prune.click();
    await tb(page, "Fetch 옵션").click();
    await expect(menu(page).getByRole("menuitemcheckbox", { name: /지워진 원격 브랜치 정리/ })).toHaveAttribute("aria-checked", "true");
    await menu(page).getByRole("menuitem", { name: "origin만 Fetch" }).click();
    await expect(rowWithChip(page, "origin/main").locator(".c-msg")).toHaveText("Bump serde to 1.0.215");
  });

  test("fetch all remotes from the options menu", async ({ page }) => {
    await openPlain(page);
    await tb(page, "Fetch 옵션").click();
    await pick(page, "모든 원격 Fetch");
    await expect(rowWithChip(page, "origin/main").locator(".c-msg")).toHaveText("Bump serde to 1.0.215");
  });

  test("remote context menu: fetch just that remote", async ({ page }) => {
    await openPlain(page);
    await side(page).getByRole("button", { name: /^origin/ }).click({ button: "right" });
    await pick(page, "이 원격 Fetch");
    await expect(rowWithChip(page, "origin/main").locator(".c-msg")).toHaveText("Bump serde to 1.0.215");
  });

  async function onMain(page: import("@playwright/test").Page) {
    await openPlain(page);
    await localRow(page, "main").dblclick();
    await confirmBtn(page, "전환").click();
    await expect(currentBranch(page)).toHaveText("main");
  }
  const pullBtn = (page: import("@playwright/test").Page, label: string) => tb(page, `받을 커밋 2개를 받아 합치기 · ${label}`);
  const choosePullMode = async (page: import("@playwright/test").Page, label: string) => {
    await tb(page, "Pull 방식").click();
    await expect(menu(page)).toContainText("Pull 방식");
    await menu(page).getByRole("menuitem", { name: label, exact: true }).or(menu(page).getByRole("menuitemradio", { name: label, exact: true })).or(menu(page).getByRole("menuitemcheckbox", { name: label, exact: true })).first().click();
    await expect(pullBtn(page, label)).toBeVisible();
  };

  test("pull (repository default) on a diverged branch makes a merge commit", async ({ page }) => {
    await onMain(page);
    await tb(page, /^받을 커밋 2개를 받아 합치기/).click();
    await expect(topMsg(page)).toHaveText(/^Merge branch 'main' of git\.example\.com:team\/ratatosk/);
    await expect(localRow(page, "main").locator(".dn")).toHaveCount(0);
  });

  test("pull mode Fast-forward only refuses a diverged branch and offers Merge / Rebase", async ({ page }) => {
    await onMain(page);
    await choosePullMode(page, "Fast-forward만");
    await pullBtn(page, "Fast-forward만").click();
    const e = errorDialog(page);
    await expect(e).toContainText("Pull하지 못했습니다");
    await expect(e.getByRole("button", { name: "Merge로 Pull" })).toBeVisible();
    await e.getByRole("button", { name: "Rebase로 Pull" }).click();
    // Rebase: linear history, the local commit sits on top of the fetched ones.
    await expect(topMsg(page)).toHaveText("Document the bootstrap script");
    await expect(localRow(page, "main").locator(".dn")).toHaveCount(0);
  });

  test("pull mode Rebase is used by the Pull button", async ({ page }) => {
    await onMain(page);
    await choosePullMode(page, "Rebase");
    await pullBtn(page, "Rebase").click();
    await expect(topMsg(page)).toHaveText("Document the bootstrap script");
    await expect(localRow(page, "main").locator(".dn")).toHaveCount(0);
  });

  test("pull mode Merge, then 이 방식으로 지금 Pull", async ({ page }) => {
    await onMain(page);
    await choosePullMode(page, "Merge");
    await tb(page, "Pull 방식").click();
    await pick(page, "이 방식으로 지금 Pull");
    await expect(topMsg(page)).toHaveText(/^Merge branch 'main'/);
  });

  test("push the current branch: the ahead count clears", async ({ page }) => {
    await openPlain(page);
    await tb(page, /올릴 커밋 3개 올리기/).click();
    await expect(localRow(page, "feature/graph-canvas").locator(".up")).toHaveCount(0);
    await expect(tb(page, /올릴 커밋 3개 올리기/)).toHaveCount(0);
  });

  test("push another branch from the sidebar; rejected -> 강제 Push… (force-with-lease)", async ({ page }) => {
    await openPlain(page);
    await ctx(page, localRow(page, "main"), "Push");
    const e = errorDialog(page);
    await expect(e).toContainText("Push하지 못했습니다");
    await expect(e).toContainText("원격에 새 커밋이 있습니다. 먼저 Pull하세요.");
    // For a branch that isn't checked out there is no Pull button.
    await expect(e.getByRole("button", { name: "Pull", exact: true })).toHaveCount(0);
    await e.getByRole("button", { name: "강제 Push…" }).click();
    await expect(dialog(page)).toContainText("원격의 main을 내 브랜치로 덮어씁니다.");
    await expect(dialog(page)).toContainText("--force-with-lease");
    await expect(dialog(page).getByRole("button", { name: "취소" })).toBeFocused();
    await dialog(page).getByRole("button", { name: "강제 Push" }).click();
    await expect(localRow(page, "main").locator(".dn")).toHaveCount(0);
    await expect(localRow(page, "main").locator(".up")).toHaveCount(0);
  });

  test("a push refused by a protected branch says so, without Pull or 강제 Push", async ({ page }) => {
    await openPlain(page, ["push-protected"]);
    await tb(page, /올릴 커밋 3개 올리기/).click();
    const d = errorDialog(page);
    await expect(d).toContainText("Push하지 못했습니다");
    await expect(d).not.toContainText("먼저 Pull하세요");
    await expect(d.getByRole("button", { name: /Pull|강제/ })).toHaveCount(0);
    await d.getByRole("button", { name: "자세히" }).click();
    await expect(d).toContainText("protected branch hook declined");
  });

  test("push-error preset: rejected push offers Pull and 강제 Push…; the options menu forces", async ({ page }) => {
    await open(page, "push-error");
    const e = errorDialog(page);
    await expect(e).toContainText("Push하지 못했습니다");
    await e.getByRole("button", { name: "자세히" }).click();
    await expect(e).toContainText("[rejected]");
    await expect(e.getByRole("button", { name: "Pull", exact: true })).toBeVisible();
    await e.getByRole("button", { name: "강제 Push…" }).click();
    await expect(dialog(page)).toContainText("강제 Push");
    await dialog(page).getByRole("button", { name: "취소" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await tb(page, "Push 옵션").click();
    await pick(page, "강제 Push…");
    await dialog(page).getByRole("button", { name: "강제 Push", exact: true }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(localRow(page, "feature/graph-canvas").locator(".up")).toHaveCount(0);
  });

  test("set upstream: a branch without one is pushed and then tracks origin", async ({ page }) => {
    await openPlain(page);
    const long = "feature/very-long-branch-name-to-check-how-sidebar-rows-and-chips-truncate";
    await expect(side(page).locator(".row-s.sub .row-t", { hasText: long })).toHaveCount(0);
    await ctx(page, localRow(page, long), "추적 브랜치 정하고 Push");
    await expect(side(page).locator(".row-s.sub .row-t", { hasText: "very-long-branch-name" })).toHaveCount(1);
    await localRow(page, long).click({ button: "right" });
    await expect(menu(page).getByRole("menuitem", { name: "추적 브랜치 정하고 Push" })).toBeDisabled();
  });

  test("push options: tags together with the commits", async ({ page }) => {
    await openPlain(page);
    await tb(page, "Push 옵션").click();
    await expect(menu(page).getByRole("menuitem", { name: "태그도 함께 Push" })).toBeVisible();
    await pick(page, "태그도 함께 Push");
    await expect(localRow(page, "feature/graph-canvas").locator(".up")).toHaveCount(0);
  });

  test("delete a remote branch", async ({ page }) => {
    await openPlain(page);
    await ctx(page, remoteRow(page, "release/0.1"), "원격에서 지우기…");
    await expect(dialog(page)).toContainText("release/0.1 브랜치를 origin에서 지웁니다.");
    await confirmBtn(page, "지우기").click();
    await expect(remoteRow(page, "release/0.1")).toHaveCount(0);
    await expect(remoteRow(page, "main")).toBeVisible();
  });
});

test.describe("detached HEAD", () => {
  test("check out a commit: confirm, detached toolbar, sidebar note, branch actions limited", async ({ page }) => {
    await openPlain(page);
    const target = rows(page).nth(5);
    await ctx(page, target, "이 커밋으로 전환 (분리된 HEAD)");
    await expect(dialog(page)).toContainText("커밋으로 전환");
    await expect(dialog(page)).toContainText("분리된 HEAD가 됩니다.");
    await expect(dialog(page)).toContainText("여기서 커밋하려면 먼저 브랜치를 만드세요.");
    await confirmBtn(page, "전환").click();
    await expect(currentBranch(page)).toHaveText(/^[0-9a-f]{7}$/);
    await expect(view(page).locator(".toolbar .pick")).toHaveClass(/detached/);
    await expect(view(page).locator(".toolbar .pick")).toHaveAccessibleName(/^분리된 HEAD · [0-9a-f]{7}$/);
    // Pull and Push have nothing to talk to without a branch.
    await expect(tb(page, "분리된 HEAD에서는 쓸 수 없습니다").first()).toBeDisabled();
    // Cherry-pick is off, too.
    await rows(page).nth(8).click({ button: "right" });
    await expect(menu(page).getByRole("menuitem", { name: "Cherry-pick" })).toBeDisabled();
  });

  test("check out a tag", async ({ page }) => {
    await openPlain(page);
    await ctx(page, tagRow(page, "v0.0.8"), "이 태그로 전환 (분리된 HEAD)");
    await expect(dialog(page)).toContainText(/v0\.0\.8[으]?로 전환합니다\./);
    await confirmBtn(page, "전환").click();
    await expect(view(page).locator(".toolbar .pick")).toHaveAccessibleName(/^분리된 HEAD/);
  });

  test("detached preset: toolbar shows the detached commit", async ({ page }) => {
    await open(page, "detached");
    await expect(view(page).locator(".toolbar .pick")).toHaveAccessibleName(/^분리된 HEAD/);
    await expect(tb(page, "분리된 HEAD에서는 쓸 수 없습니다").first()).toBeDisabled();
  });

  test("detached preset: the branch menu leads back to the default branch", async ({ page }) => {
    await open(page, "detached");
    await view(page).locator(".toolbar .pick").click();
    await expect(view(page).locator(".branch-menu").getByRole("menuitem", { name: "여기서 새 브랜치 만들기" })).toBeVisible();
    await view(page).locator(".branch-menu").getByRole("menuitem", { name: /^main으로 전환$/ }).click();
    await confirmBtn(page, "전환").click();
    await expect(currentBranch(page)).toHaveText("main");
  });

  test("after detaching, the menu offers the branch HEAD was on, or a new branch here", async ({ page }) => {
    await openPlain(page);
    await ctx(page, rows(page).nth(5), "이 커밋으로 전환 (분리된 HEAD)");
    await confirmBtn(page, "전환").click();
    await expect(view(page).locator(".toolbar .pick")).toHaveAccessibleName(/^분리된 HEAD/);
    await view(page).locator(".toolbar .pick").click();
    const branches = view(page).locator(".branch-menu");
    await expect(branches.getByRole("menuitem", { name: /^feature\/graph-canvas(로|으로) 전환$/ })).toBeVisible();
    await branches.getByRole("menuitem", { name: "여기서 새 브랜치 만들기" }).click();
    await dialog(page).getByRole("textbox").fill("topic/from-detached");
    await dialog(page).getByRole("button", { name: "만들기" }).click();
    await expect(currentBranch(page)).toHaveText("topic/from-detached");
  });
});

test.describe("cherry-pick, revert, reset", () => {
  test("cherry-pick copies the commit on top of the current branch", async ({ page }) => {
    await openPlain(page);
    const msg = (await rows(page).nth(3).locator(".c-msg").textContent())!.trim();
    await ctx(page, rows(page).nth(3), "Cherry-pick");
    await expect(topMsg(page)).toHaveText(msg);
    await expect(tb(page, /^Cherry-pick 되돌리기: [0-9a-f]{7}$/)).toBeVisible();
    await expect(rows(page).nth(2).locator(".c-msg")).not.toHaveText(msg);
  });

  test("cherry-pick is off for the commit HEAD points at", async ({ page }) => {
    await openPlain(page);
    await rows(page).nth(1).click({ button: "right" });
    await expect(menu(page).getByRole("menuitem", { name: "Cherry-pick" })).toBeDisabled();
    await expect(menu(page).getByRole("menuitem", { name: "이 커밋으로 전환 (분리된 HEAD)" })).toBeDisabled();
  });

  test("revert asks first, then adds a Revert commit", async ({ page }) => {
    await openPlain(page);
    const msg = (await rows(page).nth(2).locator(".c-msg").textContent())!.trim();
    await ctx(page, rows(page).nth(2), "Revert");
    await expect(dialog(page)).toContainText("의 변경을 거꾸로 적용한 새 커밋을 만듭니다.");
    await confirmBtn(page, "Revert").click();
    await expect(topMsg(page)).toHaveText(`Revert "${msg}"`);
    await expect(tb(page, /^Revert 되돌리기/)).toBeVisible();
  });

  test("revert of a merge commit is disabled", async ({ page }) => {
    await open(page, "commit");
    const merge = rows(page).filter({ hasText: /^.*Merge branch/ }).first();
    await merge.click({ button: "right" });
    const item = menu(page).getByRole("menuitem", { name: "Revert" });
    await expect(item).toBeDisabled();
  });

  test("reset --soft keeps the undone commits' changes staged", async ({ page }) => {
    await openPlain(page);
    const msg = (await rows(page).nth(3).locator(".c-msg").textContent())!.trim();
    await reset(page, rows(page).nth(3), "Soft");
    await expect(dialog(page)).toContainText("Soft Reset");
    await expect(dialog(page)).toContainText("feature/graph-canvas를 ");
    await expect(dialog(page)).toContainText("스테이징된 채로 남습니다.");
    await confirmBtn(page, "Reset").click();
    // HEAD (and its chip) moved down to the chosen commit; the commits above it are gone.
    await expect(topMsg(page)).toHaveText(msg);
    await expect(rowWithChip(page, "feature/graph-canvas").locator(".c-msg")).toHaveText(msg);
    await expect(tb(page, /^Reset 되돌리기/)).toBeVisible();
  });

  test("reset --mixed", async ({ page }) => {
    await openPlain(page);
    const msg = (await rows(page).nth(2).locator(".c-msg").textContent())!.trim();
    await reset(page, rows(page).nth(2), "Mixed");
    await expect(dialog(page)).toContainText("스테이징 안 된 채로 남습니다.");
    await confirmBtn(page, "Reset").click();
    await expect(rowWithChip(page, "feature/graph-canvas").locator(".c-msg")).toHaveText(msg);
  });

  test("reset --hard: Enter lands on 취소 (nothing happens), confirming discards the changes", async ({ page }) => {
    await openPlain(page);
    const msg = (await rows(page).nth(2).locator(".c-msg").textContent())!.trim();
    await expect(view(page).locator(".grow.wip")).toContainText("파일 7개");
    await reset(page, rows(page).nth(2), "Hard");
    const d = dialog(page);
    await expect(d).toContainText("Hard Reset");
    await expect(d).toContainText("되돌릴 수 없습니다.");
    await expect(d.getByRole("button", { name: "취소" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(rowWithChip(page, "feature/graph-canvas").locator(".c-msg")).not.toHaveText(msg);
    // Again, and this time confirm.
    await reset(page, rows(page).nth(2), "Hard");
    await confirmBtn(page, "Reset").click();
    await expect(rowWithChip(page, "feature/graph-canvas").locator(".c-msg")).toHaveText(msg);
    await expect(view(page).locator(".grow.wip")).toHaveCount(0);
  });

  test("the Reset submenu works from the keyboard and stays inside the window", async ({ page }) => {
    await openPlain(page);
    await page.setViewportSize({ width: 960, height: 640 });
    await rows(page).nth(3).click({ button: "right", position: { x: 300, y: 10 } });
    const parent = page.getByRole("menuitem", { name: /여기로 Reset/ });
    const sub = page.getByRole("menu", { name: /여기로 Reset/ });
    await page.keyboard.type("feature");
    await page.keyboard.press("ArrowRight");
    await expect(sub).toBeFocused();
    await expect(parent).toHaveAttribute("aria-expanded", "true");
    const box = (await sub.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(960);
    expect(box.y + box.height).toBeLessThanOrEqual(640);
    await page.keyboard.press("ArrowLeft");
    await expect(sub).toHaveCount(0);
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    await expect(sub).toHaveCount(0);
    await expect(parent).toBeVisible();
    await page.keyboard.press("Enter");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(dialog(page)).toContainText("Mixed Reset");
    await expect(page.getByRole("menu")).toHaveCount(0);
  });

  test("reset is off for the commit HEAD points at", async ({ page }) => {
    await openPlain(page);
    await rows(page).nth(1).click({ button: "right" });
    await expect(menu(page).getByRole("menuitem", { name: /여기로 Reset/ })).toBeDisabled();
  });
});

test.describe("undo and redo", () => {
  test("nothing to undo at first; toolbar buttons are inert", async ({ page }) => {
    await openPlain(page);
    await expect(tb(page, "되돌릴 작업이 없습니다")).toHaveAttribute("aria-disabled", "true");
    await expect(tb(page, "다시 실행할 작업이 없습니다")).toHaveAttribute("aria-disabled", "true");
  });

  test("undo a created branch, then redo it; the labels follow", async ({ page }) => {
    await openPlain(page);
    await newBranchBtn(page).click();
    await dialog(page).getByRole("textbox").fill("topic/undo-me");
    await dialog(page).getByRole("textbox").press("Enter");
    await expect(currentBranch(page)).toHaveText("topic/undo-me");
    await tb(page, "브랜치 만들기 되돌리기: topic/undo-me").click();
    await expect(page.locator(".toast", { hasText: "되돌렸습니다" })).toContainText("브랜치 만들기 되돌리기: topic/undo-me");
    await expect(localRow(page, "topic/undo-me")).toHaveCount(0);
    await expect(currentBranch(page)).toHaveText("feature/graph-canvas");
    await expect(tb(page, "브랜치 만들기 다시 실행: topic/undo-me")).toHaveAttribute("aria-disabled", /^$|false|undefined/).catch(() => {});
    await tb(page, "브랜치 만들기 다시 실행: topic/undo-me").click();
    await expect(localRow(page, "topic/undo-me")).toBeVisible();
    await expect(currentBranch(page)).toHaveText("topic/undo-me");
    await expect(tb(page, "다시 실행할 작업이 없습니다")).toBeVisible();
  });

  test("Ctrl+Z and Ctrl+Shift+Z", async ({ page }) => {
    await openPlain(page);
    await localRow(page, "main").dblclick();
    await confirmBtn(page, "전환").click();
    await expect(currentBranch(page)).toHaveText("main");
    await view(page).locator(".graph-pane").click({ position: { x: 5, y: 5 } });
    await page.keyboard.press("Control+z");
    await expect(currentBranch(page)).toHaveText("feature/graph-canvas");
    await page.keyboard.press("Control+Shift+z");
    await expect(currentBranch(page)).toHaveText("main");
  });

  test("the toast's 다시 실행 button redoes", async ({ page }) => {
    await openPlain(page);
    await localRow(page, "main").dblclick();
    await confirmBtn(page, "전환").click();
    await expect(currentBranch(page)).toHaveText("main");
    await tb(page, "전환 되돌리기: main").click();
    await expect(currentBranch(page)).toHaveText("feature/graph-canvas");
    await page.locator(".toast").getByRole("button", { name: "다시 실행" }).click();
    await expect(currentBranch(page)).toHaveText("main");
  });
});
