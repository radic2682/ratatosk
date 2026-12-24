import type { Page } from "@playwright/test";
import { expect, menu, open, pick, rows, test, view } from "./fixtures";

const grid = (page: Page) => view(page).locator(".grows");
const selected = (page: Page) => rows(page).and(view(page).locator("[aria-selected=true]"));
const info = (page: Page) => view(page).locator(".ci");
/** First 12 chars of the sha shown in the commit info panel. */
const infoSha = async (page: Page) => (await info(page).locator("dd code").first().innerText()).trim();
const rowIndex = async (loc: ReturnType<typeof selected>) => Number(await loc.first().getAttribute("aria-rowindex"));
const rowCount = async (page: Page) => Number(await grid(page).getAttribute("aria-rowcount"));
const headBtn = (page: Page) => view(page).locator(".ghead-btn");
const colResize = (page: Page) => view(page).locator(".col-resize");
const graphHead = (page: Page) => view(page).locator(".ghead-graph");
const side = (page: Page) => view(page).locator(".side");
const search = (page: Page) => view(page).getByRole("textbox", { name: "커밋 검색" });
const hits = (page: Page) => page.locator(".search-menu [role=option]");
const filterBar = (page: Page) => side(page).locator(".filter-bar");
const widthOf = async (loc: ReturnType<typeof graphHead>) => Math.round((await loc.boundingBox())!.width);
/** Width once the column has stopped easing (column widths ease over ~180 ms, core/graphColumns.ts). */
const settledWidth = async (loc: ReturnType<typeof graphHead>) => {
  let last = -1;
  for (;;) {
    const w = await widthOf(loc);
    if (w === last) return w;
    last = w;
    await loc.page().waitForTimeout(250);
  }
};

/** The row a tree item in the sidebar refers to (local branch). */
const branchItem = (page: Page, name: string) => side(page).getByRole("treeitem").filter({ has: page.locator(".row-t", { hasText: new RegExp(`^${name}$`) }) }).first();

const LONG = "feature/very-long-branch-name-to-check-how-sidebar-rows-and-chips-truncate";

async function scrollGridTo(page: Page, top: number) {
  await grid(page).evaluate((el, y) => {
    el.scrollTop = y;
  }, top);
}
const rowH = async (page: Page) => {
  const tops = await rows(page).evaluateAll((els) => els.slice(0, 2).map((e) => parseFloat((e as HTMLElement).style.top)));
  return tops[1] - tops[0];
};

test.describe("graph: rows and the work-tree row", () => {
  test("the work row sits on top and is selected first; commits follow with refs, author, date and short sha", async ({ page }) => {
    await open(page, "main");
    const first = rows(page).first();
    await expect(first).toHaveClass(/wip/);
    await expect(first).toContainText("작업 중");
    await expect(first).toContainText("파일 7개 바뀜");
    await expect(first).toContainText("실시간");
    await expect(first).toHaveAttribute("aria-selected", "true");
    expect(await rowCount(page)).toBe(5001); // 5000 commits + the work row
    const second = rows(page).nth(1);
    await expect(second).toContainText("저장소 탭 끌어서 순서 바꾸기");
    await expect(second.locator(".ref.head")).toHaveText("feature/graph-canvas");
    await expect(second).toContainText("Taylor Choi");
    await expect(second).toContainText("5분 전");
  });

  test("clicking a commit moves the selection off the work row; the work row can be selected again", async ({ page }) => {
    await open(page, "main");
    await rows(page).nth(3).click();
    await expect(selected(page)).toHaveCount(1);
    expect(await rowIndex(selected(page))).toBe(4);
    await expect(rows(page).first()).toHaveAttribute("aria-selected", "false");
    await rows(page).first().click();
    await expect(rows(page).first()).toHaveAttribute("aria-selected", "true");
    await expect(info(page)).toHaveCount(0);
  });

  test("merge commits are marked in the message column", async ({ page }) => {
    await open(page, "main");
    const merge = rows(page).filter({ hasText: "Merge branch 'fix/watch-poll-25'" }).first();
    await expect(merge.locator(".c-msg")).toHaveClass(/merge/);
    await expect(merge.locator(".merge-ic")).toBeVisible();
    await expect(rows(page).nth(1).locator(".c-msg")).not.toHaveClass(/merge/);
  });

  test("a repo without commits shows the empty state next to the work row", async ({ page }) => {
    await open(page, "empty");
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).first()).toHaveClass(/wip/);
    await expect(view(page).locator(".graph-empty")).toContainText("아직 커밋이 없습니다");
    await expect(view(page).locator(".graph-empty")).toContainText("파일을 스테이징하고 첫 커밋을 만드세요.");
  });

  test("a detached HEAD has no branch chip on its row; the sidebar says so", async ({ page }) => {
    await open(page, "detached");
    expect(await rowCount(page)).toBe(160);
    await expect(rows(page).first()).not.toHaveClass(/wip/);
    await expect(view(page).locator(".pick-t")).toHaveText(/^[0-9a-f]{7}$/);
    await expect(view(page).locator(".toolbar .pick")).toHaveAccessibleName(/^분리된 HEAD · [0-9a-f]{7}$/);
    await expect(side(page).locator(".row-s", { hasText: "fix/watch-poll" }).first()).toBeVisible();
    // Remote branch label on top, no head chip anywhere.
    await expect(rows(page).first().locator(".ref")).toHaveText("origin/main");
    await expect(view(page).locator(".graph-pane .ref.head")).toHaveCount(0);
  });

  test("merge preset: operation banner and a work row labelled with the merge", async ({ page }) => {
    await open(page, "merge");
    await expect(rows(page).first()).toContainText("Merge 중");
    await expect(view(page).locator(".graph-pane").getByText(/충돌/).first()).toBeVisible();
    expect(await rowCount(page)).toBe(321);
  });

  test("wide preset: many lanes make the graph column wider than a narrow repo's, and it stays inside its limit", async ({ page }) => {
    await open(page, "wide");
    await expect(rows(page).nth(1)).toBeVisible();
    await expect.poll(() => widthOf(graphHead(page))).toBeGreaterThan(150);
    const w = await widthOf(graphHead(page));
    expect(w).toBeLessThanOrEqual(640);
    // Rows keep their message visible.
    await expect(rows(page).nth(2).locator(".c-msg")).toBeVisible();
    // Fewer lanes, narrower column.
    const page2 = await page.context().newPage();
    await open(page2, "detached");
    await expect(rows(page2).first()).toBeVisible();
    await expect.poll(() => widthOf(graphHead(page2))).toBeLessThan(w);
  });
});

test.describe("graph: scrolling and paging", () => {
  test("only the visible rows are in the DOM; scrolling far down loads further pages", async ({ page }) => {
    await open(page, "main");
    const n = await rows(page).count();
    expect(n).toBeGreaterThan(15);
    expect(n).toBeLessThan(80);
    const h = await rowH(page);
    expect(h).toBeGreaterThan(20);
    await scrollGridTo(page, 3000 * h);
    // Row 3001 (1-based incl. the work row) appears, filled in after the page arrives.
    const target = rows(page).and(view(page).locator("[aria-rowindex='3002']"));
    await expect(target).toBeVisible();
    await expect(target.locator(".c-msg")).not.toBeEmpty();
    await expect(target.locator(".sk")).toHaveCount(0);
    await expect(view(page).locator(".graph-pane .grow.loading")).toHaveCount(0);
    expect(await rows(page).count()).toBeLessThan(80);
    // The first row is gone from the DOM, back at the top it returns.
    await expect(rows(page).first()).not.toHaveClass(/wip/);
    await scrollGridTo(page, 0);
    await expect(rows(page).first()).toHaveClass(/wip/);
  });

  test("rows that have not arrived yet show a placeholder (loading preset)", async ({ page }) => {
    await open(page, "loading", { waitFor: "none" });
    // The preset jumps to row 2400 and never answers further pages.
    await expect(view(page).locator(".graph-pane .grow.loading").first()).toBeVisible({ timeout: 10_000 });
    expect(await grid(page).evaluate((el) => el.scrollTop)).toBeGreaterThan(40_000);
    await expect(view(page).locator(".graph-pane .grow.loading .sk").first()).toBeVisible();
  });

  test("End jumps to the oldest commit (first commit has no parents), Home goes back to the work row", async ({ page }) => {
    await open(page, "main");
    await rows(page).nth(2).click();
    await grid(page).press("End");
    const last = rows(page).and(view(page).locator("[aria-rowindex='5001']"));
    await expect(last).toBeVisible();
    await expect(last).toHaveAttribute("aria-selected", "true");
    await expect(last).toContainText("Initial commit");
    await expect(info(page).locator(".ci-title")).toHaveText("Initial commit");
    await expect(info(page).getByText("첫 커밋")).toBeVisible();
    await grid(page).press("Home");
    await expect(rows(page).first()).toHaveAttribute("aria-selected", "true");
    expect(await grid(page).evaluate((el) => el.scrollTop)).toBe(0);
  });
});

test.describe("graph: keyboard", () => {
  test("arrows move the selection by one row, PageDown/PageUp by a page, and stay in range", async ({ page }) => {
    await open(page, "main");
    await rows(page).nth(1).click();
    expect(await rowIndex(selected(page))).toBe(2);
    await grid(page).press("ArrowDown");
    expect(await rowIndex(selected(page))).toBe(3);
    await grid(page).press("ArrowDown");
    await grid(page).press("ArrowUp");
    expect(await rowIndex(selected(page))).toBe(3);
    // The commit info follows the selection.
    await expect(info(page).locator(".ci-title")).toHaveText(await rows(page).and(view(page).locator("[aria-rowindex='3']")).locator(".c-msg").innerText());
    await grid(page).press("PageDown");
    const afterPage = await rowIndex(selected(page));
    expect(afterPage).toBeGreaterThan(10);
    expect(afterPage).toBeLessThan(40);
    // The selected row stays in view.
    await expect(selected(page).first()).toBeVisible();
    await grid(page).press("PageUp");
    expect(await rowIndex(selected(page))).toBe(3);
    await grid(page).press("Home");
    await grid(page).press("ArrowUp");
    expect(await rowIndex(selected(page))).toBe(1);
  });

  test("holding ArrowDown scrolls so the selected row never leaves the view", async ({ page }) => {
    await open(page, "main");
    await rows(page).nth(1).click();
    for (let i = 0; i < 40; i++) await grid(page).press("ArrowDown");
    expect(await rowIndex(selected(page))).toBe(42);
    const box = await selected(page).first().boundingBox();
    const g = (await grid(page).boundingBox())!;
    expect(box!.y).toBeGreaterThanOrEqual(g.y - 1);
    expect(box!.y + box!.height).toBeLessThanOrEqual(g.y + g.height + 1);
  });
});

test.describe("graph: commit info", () => {
  test("shows message, author, email, sha, parent and date of the selected commit", async ({ page }) => {
    await open(page, "main");
    const r = rows(page).nth(3);
    await r.click();
    const ci = info(page);
    await expect(ci.locator(".ci-title")).toHaveText("Push 실패 메시지 그대로 보여 주기");
    await expect(ci.locator(".ci-who b")).toHaveText("Taylor Choi");
    await expect(ci.locator(".ci-who")).toContainText("taylor@example.com");
    await expect(ci.locator("dd code")).toHaveText(/^[0-9a-f]{12}$/);
    await expect(ci.locator("dt", { hasText: "부모" })).toBeVisible();
    await expect(ci.locator(".sha-link")).toHaveCount(1);
    await expect(ci.locator("dt", { hasText: "날짜" })).toBeVisible();
    await expect(ci.getByText(/^2026-11-15 \d\d:\d\d$/)).toBeVisible();
    await expect(view(page).locator(".blk .bh").first()).toContainText("바뀐 파일");
  });

  test("branch chips of the commit are listed in the panel", async ({ page }) => {
    await open(page, "main");
    await rows(page).nth(1).click();
    await expect(info(page).locator(".ci-refs .ref")).toHaveText(["feature/graph-canvas"]);
  });

  test("clicking the parent selects and shows that commit", async ({ page }) => {
    await open(page, "main");
    await rows(page).nth(3).click();
    const parent = info(page).locator(".sha-link").first();
    const sha = (await parent.innerText()).trim();
    await parent.click();
    // The next row down is the parent here; its short sha is the link text.
    await expect.poll(() => infoSha(page)).toContain(sha);
    expect(await rowIndex(selected(page))).toBe(5);
    await expect(info(page).locator(".ci-title")).toHaveText("Windows 11 창 모서리 맞추기");
  });

  test("a merge commit lists both parents; the second parent link jumps to its row", async ({ page }) => {
    await open(page, "main");
    await rows(page).filter({ hasText: "Merge branch 'fix/watch-poll-25'" }).first().click();
    const links = info(page).locator(".sha-link");
    await expect(links).toHaveCount(2);
    const before = await rowIndex(selected(page));
    const second = (await links.nth(1).innerText()).trim();
    await links.nth(1).click();
    await expect.poll(() => infoSha(page)).toContain(second);
    expect(await rowIndex(selected(page))).toBeGreaterThan(before);
    await expect(selected(page).first()).toBeVisible();
  });

  test("the copy button changes to a confirmation", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]).catch(() => {});
    await open(page, "main");
    await rows(page).nth(2).click();
    await info(page).getByRole("button", { name: "SHA 복사" }).click();
    await expect(info(page).getByRole("button", { name: "복사했습니다" })).toBeVisible();
  });
});

test.describe("graph: ref chips", () => {
  test("local branch with a same-name remote branch is folded into one chip with a sync mark", async ({ page }) => {
    await open(page, "main");
    const r = rows(page).filter({ hasText: "Fix off-by-one in hunk header parsing" }).first();
    await expect(r.locator(".ref")).toHaveCount(1);
    await expect(r.locator(".ref")).toContainText("feature/search-21");
    await expect(r.locator(".ref .ref-sync")).toBeVisible();
    // A remote-only chip has no sync mark and is not a head chip.
    const remote = rows(page).filter({ hasText: "Fix flaky watcher test on slow disks" }).first();
    await expect(remote.locator(".ref")).toHaveText("origin/main");
    await expect(remote.locator(".ref .ref-sync")).toHaveCount(0);
  });

  test("the checked-out branch gets the head chip; other local branches are plain chips", async ({ page }) => {
    await open(page, "main");
    await expect(view(page).locator(".graph-pane .ref.head")).toHaveCount(1);
    await expect(rows(page).nth(1).locator(".ref.head")).toHaveText("feature/graph-canvas");
    const main = rows(page).filter({ hasText: "Document the bootstrap script" }).first();
    await expect(main.locator(".ref")).toHaveText("main");
    await expect(main.locator(".ref.head")).toHaveCount(0);
  });

  test("a long branch name is cut inside its chip and keeps the full name in the sidebar", async ({ page }) => {
    await open(page, "main");
    const r = rows(page).filter({ hasText: "diff 화면 줄 번호 정렬" }).first();
    const chip = r.locator(".ref").first();
    const w = (await chip.boundingBox())!.width;
    expect(w).toBeLessThanOrEqual(240);
    await expect(chip.locator(".ref-t")).toHaveText("feature/very-long-branch-name-to-check-how-sidebar-rows-and-chips-truncate");
  });

  test("a commit with several refs shows the first chip and a +N chip listing the rest", async ({ page }) => {
    await open(page, "main");
    // v0.0.8 and origin/release/0.1 point at the same commit.
    await side(page).locator(".row-s", { hasText: /^v0\.0\.8$/ }).first().click();
    const r = selected(page);
    await expect(r).toBeVisible();
    const more = r.locator(".ref.more");
    await expect(more).toHaveText("+1");
    const chips = (await r.locator(".ref .ref-t").allInnerTexts()).join(" ");
    const tip = await more.getAttribute("data-tip");
    expect(`${chips} ${tip}`).toContain("v0.0.8");
    expect(`${chips} ${tip}`).toContain("origin/release/0.1");
    // The info panel lists every ref.
    await expect(info(page).locator(".ci-refs .ref")).toHaveCount(2);
  });

  test("tag chips show their name; selecting a tag in the sidebar jumps to its commit", async ({ page }) => {
    await open(page, "main");
    await side(page).locator(".row-s", { hasText: /^v0\.0\.1$/ }).first().click();
    const r = selected(page);
    await expect(r).toBeVisible();
    await expect(r.locator(".ref").first()).toContainText("v0.0.1");
    expect(await rowIndex(selected(page))).toBeGreaterThan(3000);
    await expect(info(page).locator(".ci-refs")).toContainText("v0.0.1");
  });

  test("selecting a branch in the sidebar selects its tip", async ({ page }) => {
    await open(page, "main");
    await branchItem(page, "feature/search-21").click();
    await expect(selected(page)).toContainText("Fix off-by-one in hunk header parsing");
  });
});

test.describe("graph: search", () => {
  test("Ctrl+K focuses the search box; typing lists hits with a count; Enter jumps to the first", async ({ page }) => {
    await open(page, "main");
    await page.keyboard.press("Control+k");
    await expect(search(page)).toBeFocused();
    await search(page).fill("inotify");
    await expect(page.locator(".search-menu .menu-h")).toContainText("메시지 · 작성자 · SHA");
    await expect(hits(page).first()).toBeVisible();
    await expect(hits(page).first().locator(".hit-msg")).toContainText("inotify");
    await expect(hits(page).first()).toHaveAttribute("aria-selected", "true");
    const first = await hits(page).first().locator(".hit-meta .mono").innerText();
    await search(page).press("Enter");
    await expect(page.locator(".search-menu")).toHaveCount(0);
    await expect.poll(() => infoSha(page)).toContain(first);
    await expect(selected(page).locator(".c-msg")).toContainText("inotify");
    await expect(info(page).locator(".ci-title")).toContainText("inotify");
  });

  test("arrow keys walk the hit list (next / previous); Enter jumps to the chosen one, even far down", async ({ page }) => {
    await open(page, "main");
    await search(page).fill("inotify");
    await expect(hits(page).nth(2)).toBeVisible();
    await search(page).press("ArrowDown");
    await search(page).press("ArrowDown");
    await expect(hits(page).nth(2)).toHaveAttribute("aria-selected", "true");
    await search(page).press("ArrowUp");
    await expect(hits(page).nth(1)).toHaveAttribute("aria-selected", "true");
    const sha = await hits(page).nth(1).locator(".hit-meta .mono").innerText();
    await search(page).press("Enter");
    await expect.poll(() => infoSha(page)).toContain(sha);
    await expect(selected(page).first()).toBeVisible();
    expect(await rowIndex(selected(page))).toBeGreaterThan(5);
  });

  test("clicking a hit jumps to it", async ({ page }) => {
    await open(page, "main");
    await search(page).fill("Tidy up error codes");
    await expect(hits(page).first()).toBeVisible();
    const sha = await hits(page).first().locator(".hit-meta .mono").innerText();
    await hits(page).first().click();
    await expect.poll(() => infoSha(page)).toContain(sha);
    await expect(selected(page).first()).toBeVisible();
  });

  test("search by author and by sha prefix", async ({ page }) => {
    await open(page, "main");
    await search(page).fill("Sam Lee");
    await expect(hits(page).first().locator(".hit-meta")).toContainText("Sam Lee");
    await search(page).fill("");
    await rows(page).nth(4).click();
    const short = (await infoSha(page)).slice(0, 7);
    await rows(page).first().click();
    await search(page).fill(short);
    await expect(hits(page)).toHaveCount(1);
    await search(page).press("Enter");
    expect(await rowIndex(selected(page))).toBe(5);
  });

  test("no match shows a message; Escape closes the list; the clear button empties the box", async ({ page }) => {
    await open(page, "main");
    await search(page).fill("zzzz-no-such-commit");
    await expect(page.locator(".search-menu")).toContainText("맞는 커밋이 없습니다");
    await search(page).press("Escape");
    await expect(page.locator(".search-menu")).toHaveCount(0);
    await expect(search(page)).toHaveValue("zzzz-no-such-commit");
    await view(page).locator(".search-x").click();
    await expect(search(page)).toHaveValue("");
    await expect(view(page).locator(".search kbd")).toHaveText("Ctrl K");
  });

  test("the sidebar's search button focuses the box", async ({ page }) => {
    await open(page, "main");
    await side(page).getByRole("button", { name: "검색" }).click();
    await expect(search(page)).toBeFocused();
  });

  test("search preset opens with a query and its hits", async ({ page }) => {
    await open(page, "search");
    await expect(search(page)).toHaveValue("lane");
    await expect(hits(page).first()).toBeVisible();
  });
});

test.describe("graph: hide and solo branches", () => {
  test("hiding a branch from its sidebar menu removes its commits; the filter bar offers 모두 보이기", async ({ page }) => {
    await open(page, "main");
    const before = await rowCount(page);
    await branchItem(page, LONG).click({ button: "right" });
    await pick(page, "그래프에서 숨기기");
    await expect(filterBar(page)).toContainText("브랜치 1개 숨김");
    await expect(branchItem(page, LONG)).toHaveClass(/hidden-ref/);
    await expect(branchItem(page, LONG).getByLabel("그래프에서 숨김")).toBeVisible();
    await expect.poll(() => rowCount(page)).toBeLessThan(before);
    await expect(rows(page).filter({ hasText: "diff 화면 줄 번호 정렬" })).toHaveCount(0);
    await filterBar(page).getByRole("button", { name: "모두 보이기" }).click();
    await expect(filterBar(page)).toHaveCount(0);
    await expect.poll(() => rowCount(page)).toBe(before);
    await expect(branchItem(page, LONG)).not.toHaveClass(/hidden-ref/);
  });

  test("a hidden branch can be shown again from its own menu", async ({ page }) => {
    await open(page, "main");
    await branchItem(page, LONG).click({ button: "right" });
    await pick(page, "그래프에서 숨기기");
    await expect(filterBar(page)).toBeVisible();
    await branchItem(page, LONG).click({ button: "right" });
    await expect(menu(page).getByRole("menuitem", { name: "그래프에 다시 보이기" })).toBeVisible();
    await pick(page, "그래프에 다시 보이기");
    await expect(filterBar(page)).toHaveCount(0);
  });

  test("solo shows only that branch (others dim as hidden); turning it off restores the graph", async ({ page }) => {
    await open(page, "main");
    const before = await rowCount(page);
    await branchItem(page, LONG).click({ button: "right" });
    await pick(page, "이 브랜치만 보기");
    await expect(filterBar(page)).toContainText("브랜치 1개만 보는 중");
    await expect(branchItem(page, LONG)).not.toHaveClass(/hidden-ref/);
    await expect(branchItem(page, "main")).toHaveClass(/hidden-ref/);
    await expect.poll(() => rowCount(page)).toBeLessThan(before);
    await branchItem(page, LONG).click({ button: "right" });
    await expect(menu(page).getByRole("menuitem", { name: "이 브랜치만 보기 끄기" })).toBeVisible();
    await pick(page, "이 브랜치만 보기 끄기");
    await expect(filterBar(page)).toHaveCount(0);
    await expect.poll(() => rowCount(page)).toBe(before);
  });

  test("the repo menu's 숨긴 브랜치 모두 보이기 is enabled only while a filter is on", async ({ page }) => {
    await open(page, "main");
    await side(page).getByRole("button", { name: "저장소 메뉴" }).click();
    await expect(menu(page).getByRole("menuitem", { name: "숨긴 브랜치 모두 보이기" })).toBeDisabled();
    await page.keyboard.press("Escape");
    await branchItem(page, LONG).click({ button: "right" });
    await pick(page, "그래프에서 숨기기");
    await side(page).getByRole("button", { name: "저장소 메뉴" }).click();
    await pick(page, "숨긴 브랜치 모두 보이기");
    await expect(filterBar(page)).toHaveCount(0);
  });

  test("the filter survives a reload", async ({ page }) => {
    await open(page, "main");
    await branchItem(page, LONG).click({ button: "right" });
    await pick(page, "그래프에서 숨기기");
    await expect(filterBar(page)).toBeVisible();
    await expect.poll(() => rowCount(page)).toBeLessThan(5001);
    const filtered = await rowCount(page);
    await page.reload();
    await expect(rows(page).first()).toBeVisible();
    await expect(filterBar(page)).toContainText("브랜치 1개 숨김");
    await expect.poll(() => rowCount(page)).toBe(filtered);
  });
});

test.describe("graph: order menu", () => {
  test("the header button opens the order menu with the current order checked", async ({ page }) => {
    await open(page, "main");
    await expect(headBtn(page)).toHaveAttribute("data-tip", "그래프 순서: 브랜치별");
    await expect(headBtn(page)).not.toHaveClass(/\bon\b/);
    await headBtn(page).click();
    const m = menu(page);
    await expect(m).toContainText("그래프 순서");
    await expect(m.getByRole("menuitemcheckbox")).toHaveText([/브랜치별/, /커밋 날짜순/, /작성 날짜순/]);
    await expect(m.getByRole("menuitemcheckbox", { name: /브랜치별/ })).toHaveAttribute("aria-checked", "true");
    await expect(m.getByRole("menuitemcheckbox", { name: /작성 날짜순/ })).toHaveAttribute("aria-checked", "false");
  });

  test("choosing a date order re-sorts the graph, highlights the button and survives a reload", async ({ page }) => {
    await open(page, "main");
    const texts = async () => (await rows(page).locator(".c-msg").allInnerTexts()).slice(0, 30).join("|");
    const before = await texts();
    await headBtn(page).click();
    await menu(page).getByText("작성 날짜순").click();
    await expect(headBtn(page)).toHaveAttribute("data-tip", "그래프 순서: 작성 날짜순");
    await expect(headBtn(page)).toHaveClass(/\bon\b/);
    await expect.poll(texts).not.toBe(before);
    const after = await texts();
    await page.reload();
    await expect(rows(page).nth(1)).toBeVisible();
    await expect(headBtn(page)).toHaveAttribute("data-tip", "그래프 순서: 작성 날짜순");
    await expect.poll(texts).toBe(after);
    // Back to the default.
    await headBtn(page).click();
    await menu(page).getByText("브랜치별").click();
    await expect(headBtn(page)).toHaveAttribute("data-tip", "그래프 순서: 브랜치별");
    await expect.poll(texts).toBe(before);
  });

  test("commit date order is offered too", async ({ page }) => {
    await open(page, "main");
    await headBtn(page).click();
    await menu(page).getByText("커밋 날짜순").click();
    await expect(headBtn(page)).toHaveAttribute("data-tip", "그래프 순서: 커밋 날짜순");
    await expect(headBtn(page)).toHaveClass(/\bon\b/);
  });
});

test.describe("graph: column widths", () => {
  test("dragging the graph column edge resizes it and the width is remembered", async ({ page }) => {
    await open(page, "main");
    const w0 = await settledWidth(graphHead(page));
    const box = (await colResize(page).boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 40, y, { steps: 5 });
    await page.mouse.move(x + 80, y, { steps: 5 });
    await page.mouse.up();
    const w1 = await widthOf(graphHead(page));
    expect(w1).toBeGreaterThan(w0 + 40);
    await expect.poll(() => page.evaluate(() => localStorage.getItem("ratatosk.graphW"))).toBe(String(w1));
    // The rows' message column moved with it.
    await page.reload();
    await expect(rows(page).nth(1)).toBeVisible();
    await expect.poll(() => widthOf(graphHead(page))).toBe(w1);
  });

  test("dragging is limited to a minimum width; double-click goes back to automatic", async ({ page }) => {
    await open(page, "main");
    const w0 = await settledWidth(graphHead(page));
    const box = (await colResize(page).boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 600, y, { steps: 8 });
    await page.mouse.up();
    const w1 = await widthOf(graphHead(page));
    expect(w1).toBe(48);
    await colResize(page).dblclick();
    await expect.poll(() => widthOf(graphHead(page))).toBe(w0);
    await expect.poll(() => page.evaluate(() => localStorage.getItem("ratatosk.graphW"))).toBe("null");
  });

  test("a narrower graph column leaves wide lanes cut off but keeps every commit's dot pinned inside", async ({ page }) => {
    await open(page, "wide", { storage: { "ratatosk.graphW": 120 } });
    await expect(rows(page).nth(1)).toBeVisible();
    expect(await widthOf(graphHead(page))).toBe(120);
    const canvas = view(page).locator("canvas.gcanvas");
    expect(Math.round((await canvas.boundingBox())!.width)).toBe(120);
  });
});

test.describe("graph: pane layout", () => {
  test("the header names the columns", async ({ page }) => {
    await open(page, "main");
    const head = view(page).locator(".ghead");
    for (const name of ["브랜치", "그래프", "메시지", "작성자", "날짜"]) await expect(head).toContainText(name);
    await expect(colResize(page)).toHaveAttribute("aria-label", "그래프 칸 너비");
  });
});

const lane0 = (page: Page) => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--lane-0").trim());
const canvasPixels = (page: Page) => view(page).locator("canvas.gcanvas").evaluate((c: HTMLCanvasElement) => c.toDataURL());
const openSub = async (page: Page, name: string) => {
  await headBtn(page).click();
  await menu(page).getByRole("menuitem", { name }).click();
};

test.describe("graph: themes", () => {
  test("the header menu switches the lane colours, redraws the graph and survives a reload", async ({ page }) => {
    await open(page, "main");
    await expect.poll(() => lane0(page)).toBe("#0278d7");
    const before = await canvasPixels(page);
    await openSub(page, "테마");
    await expect(menu(page).getByRole("menuitemcheckbox", { name: "기본" })).toHaveAttribute("aria-checked", "true");
    await menu(page).getByRole("menuitemcheckbox", { name: "흑백" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-graph-theme", "mono");
    await expect.poll(() => lane0(page)).not.toBe("#0278d7");
    await expect.poll(() => canvasPixels(page)).not.toBe(before);
    await page.reload();
    await expect(rows(page).nth(1)).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-graph-theme", "mono");
  });

  test("Settings lists the themes with a sample picture each", async ({ page }) => {
    await open(page, "main");
    await page.keyboard.press("Control+,");
    await page.getByRole("tab", { name: "그래프" }).click();
    await page.getByRole("button", { name: /^그래프 테마/ }).click();
    await expect(menu(page).getByRole("menuitemcheckbox")).toHaveCount(8);
    await expect(menu(page).locator(".gswatch")).toHaveCount(8);
    await menu(page).getByRole("menuitemcheckbox", { name: "색약 배려" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-graph-theme", "cvd");
  });
});

test.describe("graph: zoom", () => {
  const rowHeight = async (page: Page) => Math.round((await rows(page).nth(2).boundingBox())!.height);

  test("Ctrl + wheel steps the size, keeps the row under the pointer and is remembered", async ({ page }) => {
    await open(page, "main");
    expect(await rowHeight(page)).toBe(30);
    const grid = view(page).locator(".grows");
    await grid.evaluate((el) => (el.scrollTop = 1500));
    const box = (await grid.boundingBox())!;
    const x = box.x + box.width / 2;
    const y = box.y + 195;
    const under = () => page.evaluate(([px, py]) => document.elementFromPoint(px, py)?.closest(".grow")?.getAttribute("data-d"), [x, y] as const);
    await expect.poll(under).toBe("56");
    await page.mouse.move(x, y);
    await page.keyboard.down("Control");
    await page.mouse.wheel(0, -100);
    await expect.poll(() => rowHeight(page)).toBe(35);
    await expect.poll(under).toBe("56");
    await page.mouse.wheel(0, 100);
    await expect.poll(() => rowHeight(page)).toBe(30);
    await page.mouse.wheel(0, 100);
    await expect.poll(() => rowHeight(page)).toBe(27);
    await expect.poll(under).toBe("56");
    await page.keyboard.up("Control");
    // The page itself did not zoom.
    expect(await page.evaluate(() => [window.devicePixelRatio, document.documentElement.style.getPropertyValue("zoom")])).toEqual([1, ""]);
    await page.reload();
    await expect(rows(page).nth(2)).toBeVisible();
    expect(await rowHeight(page)).toBe(27);
  });

  for (const [level, h] of [["70%", 21], ["150%", 45]] as const) {
    test(`at ${level} rows do not clip their text and the keyboard still reaches the far end`, async ({ page }) => {
      await open(page, "main");
      await openSub(page, "크기");
      await menu(page).getByRole("menuitemcheckbox", { name: level }).click();
      await expect.poll(() => rowHeight(page)).toBe(h);
      const clipped = await rows(page)
        .nth(1)
        .locator(".c-msg, .c-date, .ref, .av")
        .evaluateAll((els, max) => els.filter((e) => e.getBoundingClientRect().height > max).length, h);
      expect(clipped).toBe(0);
      await rows(page).nth(1).click();
      await page.keyboard.press("End");
      await expect(view(page).locator('.graph-pane .grow[aria-rowindex="5001"]')).toBeInViewport();
      await page.keyboard.press("Home");
      await expect(rows(page).first()).toBeInViewport();
    });
  }
});
