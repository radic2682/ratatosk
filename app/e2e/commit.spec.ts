import type { Page } from "@playwright/test";
import { expect, menu, open, row, rows, test, view } from "./fixtures";

// `lines` is the big demo repo (feature/graph-canvas) with 2 staged files (lanes.ts, virtual-scroll.ts)
// and 5 unstaged ones; the WIP row sits on top of the graph while anything is changed.

const summaryBox = (page: Page) => view(page).getByRole("textbox", { name: "커밋 메시지" });
const descBox = (page: Page) => view(page).getByRole("textbox", { name: "설명" });
const commitBtn = (page: Page) => view(page).locator(".cbtn");
const toast = (page: Page) => page.locator(".toast").filter({ hasNotText: /^$/ });
const stagedHead = (page: Page) => view(page).locator(".blk .bh").nth(1);
const opts = (page: Page) => view(page).locator(".commit-opts");

async function sent(page: Page, type: string): Promise<Record<string, unknown>[]> {
  return page.evaluate((t) => (window as unknown as { __ratatoskMock: { requests: Record<string, unknown>[] } }).__ratatoskMock.requests.filter((r) => r.type === t), type);
}

/** Stage everything, so a commit leaves a clean work tree. */
async function stageAll(page: Page) {
  await view(page).getByRole("button", { name: "모두 스테이징" }).click();
  await expect(view(page).getByRole("button", { name: "모두 스테이징" })).toHaveCount(0);
}

async function openOpts(page: Page) {
  await view(page).getByRole("button", { name: "커밋 옵션" }).click();
  await expect(opts(page)).toBeVisible();
}

/** The text a commit-button tooltip carries (why it is disabled). */
const why = (page: Page) => view(page).locator(".tip-wrap:has(.cbtn)").getAttribute("data-tip");

test.describe("committing", () => {
  test("summary + description commit: graph row appears, work tree lists empty, box clears", async ({ page }) => {
    await open(page, "lines");
    await stageAll(page);
    await expect(rows(page).first()).toContainText("파일 7개 바뀜");
    const before = await rows(page).count();

    await summaryBox(page).fill("Cache lane colors");
    await descBox(page).fill("Reuses the palette between frames.\nNo visible change.");
    await expect(view(page).locator(".cnt")).toHaveText("17/72");
    await expect(commitBtn(page)).toBeEnabled();
    await expect(commitBtn(page)).toHaveText("커밋");
    await commitBtn(page).click();

    // The new commit is the top row; the WIP row is gone with the last change.
    await expect(rows(page).first()).toContainText("Cache lane colors");
    await expect(rows(page).first()).not.toContainText("바뀜");
    // The WIP row was replaced by the commit row.
    await expect(rows(page)).toHaveCount(before);
    await expect(view(page).locator(".empty-state")).toContainText("바뀐 파일이 없습니다");
    await expect(view(page).locator(".phead")).toContainText("파일 0개");
    await expect(summaryBox(page)).toHaveValue("");
    await expect(descBox(page)).toHaveValue("");
    await expect(view(page).locator(".cnt")).toHaveText("0/72");

    const req = (await sent(page, "commit"))[0];
    expect(req).toMatchObject({ message: "Cache lane colors\n\nReuses the palette between frames.\nNo visible change.", amend: false });
    const t = toast(page).filter({ hasText: "커밋했습니다" });
    await expect(t).toContainText("Cache lane colors");
    await expect(t.getByRole("button", { name: "되돌리기" })).toBeVisible();
  });

  test("commit with only some files staged keeps the rest in the work tree", async ({ page }) => {
    await open(page, "lines");
    await summaryBox(page).fill("Only staged files");
    await commitBtn(page).click();
    await expect(rows(page).nth(1)).toContainText("Only staged files");
    // lanes.ts still has an unstaged hunk, so six files stay changed.
    await expect(rows(page).first()).toContainText("파일 6개 바뀜");
    await expect(view(page).locator(".blk .bh").first()).toContainText("스테이징 안 됨 6");
    await expect(stagedHead(page)).toContainText("스테이징됨 0");
    await expect(view(page).getByRole("button", { name: "모두 빼기" })).toHaveCount(0);
  });

  test("the button explains why it is off", async ({ page }) => {
    await open(page, "lines");
    await expect(commitBtn(page)).toBeDisabled();
    expect(await why(page)).toBe("커밋 메시지를 쓰세요");
    // Whitespace alone is not a message.
    await summaryBox(page).fill("   ");
    await expect(commitBtn(page)).toBeDisabled();
    await summaryBox(page).fill("Real message");
    await expect(commitBtn(page)).toBeEnabled();
    expect(await why(page)).toBeNull();
    await expect(view(page).locator(".tip-wrap:has(.cbtn)")).toHaveAttribute("data-tip-kbd", "Ctrl Enter");
    await stagedHead(page).getByRole("button", { name: "모두 빼기" }).click();
    await expect(commitBtn(page)).toBeDisabled();
    expect(await why(page)).toBe("스테이징된 파일이 없습니다");
    // Even the keyboard shortcut does nothing now.
    await summaryBox(page).press("Control+Enter");
    expect(await sent(page, "commit")).toHaveLength(0);
  });

  test("Ctrl+Enter commits from the summary box and from the description", async ({ page }) => {
    await open(page, "lines");
    await summaryBox(page).fill("From summary");
    await summaryBox(page).press("Control+Enter");
    await expect(rows(page).nth(1)).toContainText("From summary");
    expect(await sent(page, "commit")).toHaveLength(1);

    // Stage one more file and commit from the description box.
    await view(page).getByRole("option").filter({ hasText: "canvas.ts" }).dblclick();
    await summaryBox(page).fill("From description");
    await descBox(page).fill("details");
    // The shortcut does nothing until the staged file has arrived.
    await expect(commitBtn(page)).toBeEnabled();
    await descBox(page).press("Control+Enter");
    await expect(rows(page).nth(1)).toContainText("From description");
    expect((await sent(page, "commit"))[1]).toMatchObject({ message: "From description\n\ndetails" });
  });

  test("plain Enter in the summary box does not commit", async ({ page }) => {
    await open(page, "lines");
    await summaryBox(page).fill("Not yet");
    await summaryBox(page).press("Enter");
    await descBox(page).press("Enter");
    expect(await sent(page, "commit")).toHaveLength(0);
    await expect(summaryBox(page)).toHaveValue("Not yet");
  });

  test("IME composition: Ctrl+Enter / Enter while composing does not commit", async ({ page }) => {
    await open(page, "lines");
    await summaryBox(page).fill("한글 메시지");
    await summaryBox(page).dispatchEvent("compositionstart", { data: "" });
    await summaryBox(page).dispatchEvent("keydown", { key: "Enter", ctrlKey: true, isComposing: true, bubbles: true });
    await descBox(page).dispatchEvent("keydown", { key: "Enter", ctrlKey: true, isComposing: true, bubbles: true });
    await page.waitForTimeout(150);
    expect(await sent(page, "commit")).toHaveLength(0);
    await expect(summaryBox(page)).toHaveValue("한글 메시지");
    // After the composition ends, the same chord commits.
    await summaryBox(page).dispatchEvent("compositionend", { data: "" });
    await summaryBox(page).press("Control+Enter");
    await expect(rows(page).nth(1)).toContainText("한글 메시지");
    expect(await sent(page, "commit")).toHaveLength(1);
  });

  test("character counter turns over at 72", async ({ page }) => {
    await open(page, "lines");
    const cnt = view(page).locator(".cnt");
    await summaryBox(page).fill("x".repeat(72));
    await expect(cnt).toHaveText("72/72");
    await expect(cnt).not.toHaveClass(/over/);
    await summaryBox(page).fill("x".repeat(73));
    await expect(cnt).toHaveText("73/72");
    await expect(cnt).toHaveClass(/over/);
    await expect(cnt).toHaveAttribute("data-tip", "첫 줄은 72자 안쪽이 읽기 좋습니다");
    // Too long is a hint, not a block.
    await expect(commitBtn(page)).toBeEnabled();
  });
});

test.describe("amend", () => {
  test("prefills the last commit's message; a new message replaces it", async ({ page }) => {
    await open(page, "lines");
    const amend = view(page).getByLabel("Amend", { exact: true });
    await expect(amend).not.toBeChecked();
    await amend.check();
    await expect(summaryBox(page)).not.toHaveValue("");
    const original = await summaryBox(page).inputValue();
    await expect(commitBtn(page)).toHaveText("Amend");
    await expect(commitBtn(page)).toBeEnabled();
    const headCount = await rows(page).count();
    // Summaries repeat in the mock history, so count the old one rather than expect it gone.
    const oldBefore = await rows(page).filter({ hasText: original }).count();

    await summaryBox(page).fill("Reworded last commit");
    await descBox(page).fill("");
    await commitBtn(page).click();
    await expect(toast(page).filter({ hasText: "Amend했습니다" })).toContainText("Reworded last commit");
    // The message was replaced, not added: the old summary is gone from the graph, the count is the same.
    await expect(row(page, "Reworded last commit")).toBeVisible();
    await expect(rows(page).nth(1)).toContainText("Reworded last commit");
    await expect(rows(page).filter({ hasText: original })).toHaveCount(oldBefore - 1);
    await expect(rows(page)).toHaveCount(headCount);
    expect(await sent(page, "commit")).toEqual([expect.objectContaining({ amend: true, message: "Reworded last commit" })]);
    // The checkbox resets, and the staged files went into the amended commit.
    await expect(amend).not.toBeChecked();
    await expect(commitBtn(page)).toHaveText("커밋");
    await expect(stagedHead(page)).toContainText("스테이징됨 0");
  });

  test("a typed summary is kept when Amend is ticked", async ({ page }) => {
    await open(page, "lines");
    await summaryBox(page).fill("Mine");
    await view(page).getByLabel("Amend", { exact: true }).check();
    await expect(summaryBox(page)).toHaveValue("Mine");
  });

  test("Amend can run with nothing staged", async ({ page }) => {
    await open(page, "lines");
    await stagedHead(page).getByRole("button", { name: "모두 빼기" }).click();
    await summaryBox(page).fill("Message only");
    await expect(commitBtn(page)).toBeDisabled();
    await view(page).getByLabel("Amend", { exact: true }).check();
    await expect(commitBtn(page)).toBeEnabled();
    await commitBtn(page).click();
    await expect(row(page, "Message only")).toBeVisible();
  });
});

test.describe("trailers and options", () => {
  test("Signed-off-by option adds the trailer to the commit", async ({ page }) => {
    await open(page, "lines");
    await openOpts(page);
    const box = opts(page).getByLabel("Signed-off-by 붙이기");
    await expect(box).not.toBeChecked();
    await box.check();
    await summaryBox(page).fill("Signed change");
    await commitBtn(page).click();
    await expect(rows(page).nth(1)).toContainText("Signed change");
    expect((await sent(page, "commit"))[0]).toMatchObject({ signOff: true, noVerify: false });
    // The mock server appends the trailer: it shows in the commit's message. (The preset's picked
    // file still has unstaged changes, so its diff covers the graph until it is closed.)
    await page.locator(".tabview:not([hidden]) .diff-pane").getByRole("button", { name: "닫기" }).click();
    await rows(page).nth(1).click();
    await expect(page.locator(".tabview:not([hidden])")).toContainText("Signed-off-by:");
  });

  test("the sign-off default follows the setting", async ({ page }) => {
    await open(page, "lines", { storage: { "ratatosk.prefs": { signOff: true } } });
    await openOpts(page);
    await expect(opts(page).getByLabel("Signed-off-by 붙이기")).toBeChecked();
  });

  test("hook skipping is sent as noVerify", async ({ page }) => {
    await open(page, "lines");
    await openOpts(page);
    await opts(page).getByLabel("훅 건너뛰기").check();
    await summaryBox(page).fill("Skip hooks");
    await commitBtn(page).click();
    await expect.poll(async () => (await sent(page, "commit")).length).toBe(1);
    expect((await sent(page, "commit"))[0]).toMatchObject({ noVerify: true });
  });

  test("signing: follows the repo by default, can be forced on or off, and is remembered", async ({ page }) => {
    await open(page, "lines");
    await openOpts(page);
    const select = opts(page).getByRole("button", { name: /^서명:/ });
    await expect(select).toHaveAttribute("aria-label", "서명: 저장소 설정대로");
    await select.click();
    await expect(menu(page).locator("[role^=menuitem]")).toHaveText(["저장소 설정대로", "켜기", "끄기"]);
    await menu(page).locator("[role^=menuitem]").filter({ hasText: /^켜기$/ }).click();
    await expect(select).toHaveAttribute("aria-label", "서명: 켜기");
    await summaryBox(page).fill("Signed with a key");
    await commitBtn(page).click();
    await expect.poll(async () => (await sent(page, "commit")).length).toBe(1);
    expect((await sent(page, "commit"))[0]).toMatchObject({ sign: true });

    // Remembered per repo across a reload; switch it off and commit again.
    await page.reload();
    await expect(rows(page).first()).toBeVisible();
    await openOpts(page);
    const again = opts(page).getByRole("button", { name: /^서명:/ });
    await expect(again).toHaveAttribute("aria-label", "서명: 켜기");
    await again.click();
    await menu(page).locator("[role^=menuitem]").filter({ hasText: /^끄기$/ }).click();
    await view(page).getByRole("option").filter({ hasText: "canvas.ts" }).dblclick();
    await summaryBox(page).fill("Unsigned");
    await commitBtn(page).click();
    await expect.poll(async () => (await sent(page, "commit")).length).toBe(1);
    expect((await sent(page, "commit"))[0]).toMatchObject({ sign: false });
  });

  test("the default signing choice sends null", async ({ page }) => {
    await open(page, "lines");
    await summaryBox(page).fill("Default signing");
    await commitBtn(page).click();
    await expect.poll(async () => (await sent(page, "commit")).length).toBe(1);
    expect((await sent(page, "commit"))[0].sign).toBeNull();
  });

  test("co-authors: pick from recent authors, trailer is appended, chip can be removed", async ({ page }) => {
    await open(page, "lines");
    await view(page).getByRole("button", { name: "공동 작성자 추가" }).click();
    const items = menu(page).getByRole("menuitem");
    await expect(menu(page)).toContainText("최근 작성자");
    await expect(items.first()).toHaveText(/<[^>]+@example\.com>/);
    const label = (await items.first().innerText()).trim();
    const [, name, email] = /^(.*) <(.*)>$/.exec(label)!;
    await items.first().click();
    const chip = view(page).locator(".coauthors .chip");
    await expect(chip).toHaveText(name);
    await expect(chip).toHaveAttribute("data-tip", email);

    // Picked people are not offered twice.
    await view(page).getByRole("button", { name: "공동 작성자 추가" }).click();
    await expect(menu(page).getByRole("menuitem").filter({ hasText: label })).toHaveCount(0);
    await page.keyboard.press("Escape");

    await summaryBox(page).fill("Pair work");
    await descBox(page).fill("Done together.");
    await commitBtn(page).click();
    await expect.poll(async () => (await sent(page, "commit")).length).toBe(1);
    expect((await sent(page, "commit"))[0].message).toBe(`Pair work\n\nDone together.\n\nCo-authored-by: ${name} <${email}>`);
    // The chips clear with the box.
    await expect(view(page).locator(".coauthors")).toHaveCount(0);
  });

  test("a co-author chip's × removes it", async ({ page }) => {
    await open(page, "lines");
    await view(page).getByRole("button", { name: "공동 작성자 추가" }).click();
    await menu(page).getByRole("menuitem").first().click();
    await view(page).locator(".coauthors .chip").getByRole("button", { name: "빼기" }).click();
    await expect(view(page).locator(".coauthors")).toHaveCount(0);
  });
});

test.describe("template and draft", () => {
  test("commit.template prefills summary and description (comment lines dropped)", async ({ page }) => {
    await open(page, "lines", { flags: ["tpl"] });
    await expect(summaryBox(page)).toHaveValue("Add feature");
    await expect(descBox(page)).toHaveValue("Why this change");
    expect((await sent(page, "commitTemplate")).length).toBeGreaterThan(0);
  });

  test("a template does not overwrite a draft", async ({ page }) => {
    await open(page, "lines", { flags: ["tpl"] });
    await summaryBox(page).fill("Draft wins");
    await page.reload();
    await expect(summaryBox(page)).toHaveValue("Draft wins");
  });

  test("no template: the box starts empty", async ({ page }) => {
    await open(page, "lines");
    await expect(summaryBox(page)).toHaveValue("");
    await expect(descBox(page)).toHaveValue("");
  });

  test("draft survives a reload and a tab switch", async ({ page }) => {
    await open(page, "main");
    await expect(summaryBox(page)).toHaveValue("Tune graph scroll buffer");
    await summaryBox(page).fill("Half-written message");
    await descBox(page).fill("more later");
    // Switch to another tab and back.
    const tabs = page.getByRole("tab");
    await tabs.nth(1).click();
    await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
    await tabs.nth(0).click();
    await expect(summaryBox(page)).toHaveValue("Half-written message");
    await expect(descBox(page)).toHaveValue("more later");
    await page.reload();
    await expect(summaryBox(page)).toHaveValue("Half-written message");
    await expect(descBox(page)).toHaveValue("more later");
  });

  test("clearing the box drops the draft", async ({ page }) => {
    await open(page, "lines");
    await summaryBox(page).fill("temp");
    await expect.poll(() => page.evaluate(() => Object.keys(sessionStorage).filter((k) => k.startsWith("ratatosk.draft:")).length)).toBe(1);
    await summaryBox(page).fill("");
    await expect.poll(() => page.evaluate(() => Object.keys(sessionStorage).filter((k) => k.startsWith("ratatosk.draft:")).length)).toBe(0);
  });
});

test.describe("undo the last commit", () => {
  async function commitOne(page: Page, summary: string, desc = "") {
    await summaryBox(page).fill(summary);
    await descBox(page).fill(desc);
    await commitBtn(page).click();
    await expect(rows(page).nth(1)).toContainText(summary);
    await expect(summaryBox(page)).toHaveValue("");
  }

  test("the box link puts the message and trailers back into the box", async ({ page }) => {
    await open(page, "lines");
    await view(page).getByRole("button", { name: "공동 작성자 추가" }).click();
    await menu(page).getByRole("menuitem").first().click();
    const coName = (await view(page).locator(".coauthors .chip").innerText()).trim();
    await openOpts(page);
    await opts(page).getByLabel("Signed-off-by 붙이기").check();
    await commitOne(page, "Will be undone", "Body text\nsecond line");
    const link = view(page).getByRole("button", { name: "마지막 커밋 풀기" });
    await expect(link).toBeVisible();
    await link.click();

    await expect(summaryBox(page)).toHaveValue("Will be undone");
    await expect(descBox(page)).toHaveValue("Body text\nsecond line");
    // Signed-off-by is dropped (the checkbox adds it again); the co-author comes back as a chip.
    await expect(view(page).locator(".coauthors .chip")).toHaveText(coName);
    await expect(row(page, "Will be undone")).toHaveCount(0);
    await expect(toast(page).filter({ hasText: "마지막 커밋을 풀었습니다" })).toContainText("메시지는 커밋 칸에 남겼습니다");
    // The files are staged again, ready to commit.
    await expect(stagedHead(page)).not.toContainText("스테이징됨 0");
    await expect(commitBtn(page)).toBeEnabled();
    const reset = (await sent(page, "reset"))[0];
    expect(reset).toMatchObject({ target: "HEAD~1", mode: "soft" });
  });

  test("the 되돌리기 button on the 풀기 toast brings the commit back and empties the box", async ({ page }) => {
    await open(page, "lines");
    await commitOne(page, "Back and forth", "again");
    await view(page).getByRole("button", { name: "마지막 커밋 풀기" }).click();
    await expect(summaryBox(page)).toHaveValue("Back and forth");
    await toast(page).filter({ hasText: "마지막 커밋을 풀었습니다" }).getByRole("button", { name: "되돌리기" }).click();
    await expect(row(page, "Back and forth")).toHaveCount(1);
    await expect(summaryBox(page)).toHaveValue("");
    await expect(descBox(page)).toHaveValue("");
    expect(await sent(page, "undo")).toHaveLength(1);
  });

  test("the 되돌리기 button on the commit toast restores the message", async ({ page }) => {
    await open(page, "lines");
    await commitOne(page, "Oops wrong", "meant something else");
    await toast(page).filter({ hasText: "커밋했습니다" }).getByRole("button", { name: "되돌리기" }).click();
    await expect(summaryBox(page)).toHaveValue("Oops wrong");
    await expect(descBox(page)).toHaveValue("meant something else");
    await expect(row(page, "Oops wrong")).toHaveCount(0);
    expect(await sent(page, "undo")).toHaveLength(1);
    expect(await sent(page, "reset")).toHaveLength(0);
  });

  test("the toast's 되돌리기 refuses once HEAD has moved", async ({ page }) => {
    await open(page, "lines");
    await commitOne(page, "Mine", "");
    const undo = toast(page).filter({ hasText: "커밋했습니다" }).getByRole("button", { name: "되돌리기" });
    await expect(undo).toBeVisible();
    await page.evaluate(() => (window as unknown as { __ratatoskMock: { addCommits: (n: number) => void } }).__ratatoskMock.addCommits(1));
    await expect(row(page, "Remote commit")).toBeVisible();
    await undo.click();
    await expect(page.getByRole("dialog")).toContainText("그 뒤에 저장소가 바뀌었습니다.");
    await expect(row(page, "Remote commit")).toBeVisible();
    await expect(row(page, "Mine")).toBeVisible();
  });

  test("looking at a commit keeps the commit box: Amend, co-authors, options and a slow commit", async ({ page }) => {
    await open(page, "lines");
    await summaryBox(page).fill("Half written");
    await view(page).getByRole("button", { name: "공동 작성자 추가" }).click();
    await menu(page).getByRole("menuitem").first().click();
    await openOpts(page);
    await opts(page).getByLabel("훅 건너뛰기").check();
    await view(page).getByLabel("Amend", { exact: true }).check();
    const wip = view(page).getByRole("tab", { name: "작업 중인 변경" });
    // The preset opens with a file's diff over the graph.
    await view(page).locator(".dov-close").click();
    await rows(page).nth(3).click();
    await expect(summaryBox(page)).toHaveCount(0);
    await wip.click();
    await expect(summaryBox(page)).toHaveValue("Half written");
    await expect(view(page).locator(".coauthors .chip")).toHaveCount(1);
    await expect(opts(page).getByLabel("훅 건너뛰기")).toBeChecked();
    await expect(view(page).getByLabel("Amend", { exact: true })).toBeChecked();
    await view(page).getByLabel("Amend", { exact: true }).uncheck();

    // What is typed while the commit runs stays in the box.
    await page.evaluate(() => (window as unknown as { __ratatoskMock: { setSlow: (on: boolean) => void } }).__ratatoskMock.setSlow(true));
    await commitBtn(page).click();
    await rows(page).nth(3).click();
    await wip.click();
    await expect(commitBtn(page)).toBeDisabled();
    await summaryBox(page).fill("Next one");
    await expect(toast(page).filter({ hasText: "커밋했습니다" })).toBeVisible();
    await expect(summaryBox(page)).toHaveValue("Next one");
    await expect(view(page).locator(".coauthors .chip")).toHaveCount(0);
  });

  test("an undone commit's message comes back once, not on every return to the panel", async ({ page }) => {
    await open(page, "lines");
    await commitOne(page, "Quick commit", "");
    await view(page).locator(".phead").click();
    await page.keyboard.press("Control+z");
    await expect(summaryBox(page)).toHaveValue("Quick commit");
    await summaryBox(page).fill("");
    await view(page).locator(".dov-close").click();
    await rows(page).nth(3).click();
    await view(page).getByRole("tab", { name: "작업 중인 변경" }).click();
    await expect(summaryBox(page)).toHaveValue("");
  });

  test("an unpushed commit made elsewhere comes back with its own message", async ({ page }) => {
    await open(page, "lines");
    // The branch is ahead of its upstream, so its tip may be undone from the box.
    const link = view(page).getByRole("button", { name: "마지막 커밋 풀기" });
    await expect(link).toBeVisible();
    const headText = await rows(page).nth(1).innerText();
    await link.click();
    await expect(summaryBox(page)).not.toHaveValue("");
    const restored = await summaryBox(page).inputValue();
    expect(headText).toContain(restored);
    // The old tip left the graph: the row under WIP is a different commit now.
    await expect(rows(page).nth(1)).not.toHaveText(headText);
  });

  test("a typed message is not overwritten by an undo", async ({ page }) => {
    await open(page, "lines");
    await summaryBox(page).fill("Already typing");
    await view(page).getByRole("button", { name: "마지막 커밋 풀기" }).click();
    await expect(toast(page).filter({ hasText: "마지막 커밋을 풀었습니다" })).toBeVisible();
    await expect(summaryBox(page)).toHaveValue("Already typing");
  });

  test("Ctrl+Z after a commit undoes it and returns the message to the box", async ({ page }) => {
    await open(page, "lines");
    await commitOne(page, "Quick commit", "with a body");
    await view(page).locator(".phead").click();
    await page.keyboard.press("Control+z");
    await expect(summaryBox(page)).toHaveValue("Quick commit");
    await expect(descBox(page)).toHaveValue("with a body");
    await expect(row(page, "Quick commit")).toHaveCount(0);
    await expect(toast(page).filter({ hasText: "되돌렸습니다" })).toContainText("커밋 되돌리기: Quick commit");
  });

  test("a pushed or first commit has no undo link", async ({ page }) => {
    await open(page, "empty");
    await expect(view(page).getByRole("button", { name: "마지막 커밋 풀기" })).toHaveCount(0);
  });
});

test.describe("first commit and conflicts", () => {
  test("empty repo: first commit creates the root, no Amend, no undo link", async ({ page }) => {
    await open(page, "empty", { waitFor: "none" });
    await expect(view(page).locator(".phead")).toContainText("파일 1개");
    const un = view(page).getByRole("listbox", { name: "스테이징 안 됨" });
    await expect(un.getByRole("option")).toHaveCount(1);
    await expect(un.getByRole("option")).toContainText("README.md");
    await expect(view(page).getByLabel("Amend", { exact: true })).toBeDisabled();
    await expect(commitBtn(page)).toBeDisabled();

    await view(page).getByRole("button", { name: "모두 스테이징" }).click();
    await summaryBox(page).fill("Initial commit");
    await commitBtn(page).click();
    await expect(toast(page).filter({ hasText: "커밋했습니다" })).toContainText("Initial commit");
    await expect(toast(page).getByRole("button", { name: "되돌리기" })).toHaveCount(0);
    await expect(row(page, "Initial commit")).toBeVisible();
    await expect(rows(page)).toHaveCount(1);
    await expect(view(page).locator(".empty-state")).toContainText("바뀐 파일이 없습니다");
    expect((await sent(page, "commit"))[0]).toMatchObject({ message: "Initial commit", amend: false });
    // Now there is a commit to amend, but a root commit can't be undone with a soft reset.
    await expect(view(page).getByLabel("Amend", { exact: true })).toBeEnabled();
    await expect(view(page).getByRole("button", { name: "마지막 커밋 풀기" })).toHaveCount(0);
  });

  test("conflicts: commit is refused until they are resolved", async ({ page }) => {
    await open(page, "merge");
    const warn = view(page).locator(".commit-warn");
    await expect(warn).toContainText("충돌 파일 1개를 먼저 푸세요");
    // git's own merge message fills the box.
    await expect(summaryBox(page)).toHaveValue(/^Merge branch /);
    await expect(commitBtn(page)).toBeDisabled();
    expect(await why(page)).toBe("충돌을 먼저 푸세요");
    await summaryBox(page).press("Control+Enter");
    expect(await sent(page, "commit")).toHaveLength(0);

    // Resolve with "우리 것": the warning goes and the merge can be committed.
    const conflicted = view(page).getByRole("option").filter({ hasText: "boot.c" });
    await conflicted.hover();
    await conflicted.getByRole("button", { name: "우리 것" }).click();
    await expect(warn).toHaveCount(0);
    await expect(commitBtn(page)).toBeEnabled();
    await commitBtn(page).click();
    await expect.poll(async () => (await sent(page, "commit")).length).toBe(1);
    await expect(rows(page).nth(1)).toContainText("Merge branch");
    // The work tree still has Makefile, so the WIP row stays on top.
    await expect(rows(page).first()).toContainText("파일 1개 바뀜");
  });
});
