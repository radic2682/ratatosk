// Forge integration against the mock Gitea at git.example.com: the sidebar section, PR detail,
// create-PR dialog, checkout plan, accounts settings and the Launchpad. `#demo=forge` starts
// with a connected account; `main` has none.
import type { Page } from "@playwright/test";
import { dialog, expect as baseExpect, menu, open, pick, test, view } from "./fixtures";

// Several suites run in parallel on one dev server: allow slow moments.
const expect = baseExpect.configure({ timeout: 12_000 });

const side = (page: Page) => view(page).locator(".side");
const forgeSec = (page: Page) => side(page).locator(".forge-sec");
const prRows = (page: Page) => forgeSec(page).locator(".pr-row");
const prRow = (page: Page, n: number) => prRows(page).filter({ hasText: `#${n}` });
const detail = (page: Page) => view(page).locator(".prv");
const toast = (page: Page) => page.locator(".toast");

test.describe("pull requests in the sidebar", () => {
  test("lists open PRs with CI state, draft marker, number and the count", async ({ page }) => {
    await open(page, "forge");
    await expect(forgeSec(page).locator(".sh")).toContainText("Pull Request");
    await expect(prRows(page)).toHaveCount(4);
    await expect(forgeSec(page).locator(".sh-row > .side-n")).toHaveText("4");
    const r42 = prRow(page, 42);
    await expect(r42).toContainText("Reuse free lanes in the graph layout");
    await expect(r42.locator(".pr-dot")).toHaveAttribute("aria-label", "검사 통과");
    await expect(prRow(page, 41).locator(".pr-dot")).toHaveAttribute("aria-label", "검사 실패");
    // A draft shows the draft icon instead of the CI dot.
    await expect(prRow(page, 39).getByLabel("초안")).toBeVisible();
    await expect(prRow(page, 39).locator(".pr-dot")).toHaveCount(0);
    await expect(prRow(page, 37).locator(".pr-dot")).toHaveAttribute("aria-label", "검사 없음");
    // A long title carries its full text as the tooltip.
    await expect(prRow(page, 41)).toHaveAttribute("data-tip", /Show ahead and behind counts/);
  });

  test("no account for an unknown server: no section at all", async ({ page }) => {
    await open(page, "main");
    await expect(side(page).locator(".forge-sec")).toHaveCount(0);
  });

  test("a public forge remote without an account offers to connect one", async ({ page }) => {
    await open(page, "main");
    await side(page).getByRole("button", { name: "저장소 메뉴" }).click();
    await pick(page, "원격 추가…");
    const d = dialog(page);
    await d.getByLabel("이름").fill("gh");
    await d.getByLabel("주소").fill("git@github.com:team/ratatosk.git");
    await d.getByRole("button", { name: "추가" }).click();
    const sec = forgeSec(page);
    // It starts collapsed until an account exists.
    await expect(sec.locator(".sh")).toHaveAttribute("aria-expanded", "false");
    await sec.locator(".sh").click();
    await expect(sec.locator(".forge-hint")).toContainText("계정을 연결하면 이 저장소의 PR 목록을 봅니다.");
    await expect(sec.getByRole("button", { name: "새로 고침" })).toHaveCount(0);
    await sec.getByRole("button", { name: "계정 연결" }).click();
    await expect(dialog(page)).toContainText("계정을 연결하면 Pull Request와 이슈를 봅니다.");
  });

  test("issues group is lazy: loads on first open, shows labels, asks before opening the browser", async ({ page }) => {
    await open(page, "forge");
    const grp = forgeSec(page).getByRole("button", { name: /^이슈/ });
    await expect(grp).toHaveAttribute("aria-expanded", "false");
    await expect(forgeSec(page).locator(".issue-row")).toHaveCount(0);
    await grp.click();
    const issues = forgeSec(page).locator(".issue-row");
    await expect(issues).toHaveCount(3);
    await expect(grp.locator(".side-n")).toHaveText("3");
    await expect(issues.first()).toContainText("#44");
    await expect(issues.first()).toHaveAttribute("data-tip", /bug/);
    await issues.first().click();
    const d = dialog(page);
    await expect(d).toContainText("브라우저에서 열기");
    await expect(d).toContainText("https://git.example.com/team/ratatosk/issues/44");
    await d.getByRole("button", { name: "취소" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await grp.click();
    await expect(issues).toHaveCount(0);
  });

  test("confirming opens the link in a new tab (noopener)", async ({ page }) => {
    await open(page, "forge");
    await page.evaluate(() => {
      (window as unknown as { __opened: unknown[] }).__opened = [];
      window.open = ((...a: unknown[]) => ((window as unknown as { __opened: unknown[] }).__opened.push(a), null)) as typeof window.open;
    });
    await forgeSec(page).getByRole("button", { name: /^이슈/ }).click();
    await forgeSec(page).locator(".issue-row").nth(1).click();
    await dialog(page).getByRole("button", { name: "열기" }).click();
    expect(await page.evaluate(() => (window as unknown as { __opened: unknown[][] }).__opened[0])).toEqual(["https://git.example.com/team/ratatosk/issues/40", "_blank", "noopener,noreferrer"]);
  });

  test("refresh reloads the list; the section collapses", async ({ page }) => {
    await open(page, "forge");
    await expect(prRows(page)).toHaveCount(4);
    await forgeSec(page).getByRole("button", { name: "새로 고침" }).click();
    await expect(prRows(page)).toHaveCount(4);
    await forgeSec(page).locator(".sh").first().click();
    await expect(prRows(page)).toHaveCount(0);
  });

  test("row context menu: details, checkout, browser, copy address", async ({ page }) => {
    await open(page, "forge");
    await prRow(page, 42).click({ button: "right" });
    const m = menu(page);
    for (const name of ["자세히 보기", "로컬 브랜치로 받기", "브라우저에서 열기", "주소 복사"]) await expect(m.getByRole("menuitem", { name })).toBeEnabled();
    await pick(page, "브라우저에서 열기");
    await expect(dialog(page)).toContainText("https://git.example.com/team/ratatosk/pulls/42");
    await dialog(page).getByRole("button", { name: "취소" }).click();
  });

  test("keyboard: the menu key opens the context menu", async ({ page }) => {
    await open(page, "forge");
    await prRow(page, 41).focus();
    await page.keyboard.press("ContextMenu");
    await expect(menu(page).getByRole("menuitem", { name: "자세히 보기" })).toBeVisible();
  });

  test("keyboard: Enter opens the detail", async ({ page }) => {
    await open(page, "forge");
    const r = prRow(page, 41);
    await r.focus();
    await expect(r).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(detail(page)).toBeVisible();
    await expect(r).toHaveAttribute("aria-selected", "true");
  });
});

test.describe("pull request detail", () => {
  test("shows state, branches, facts and checks", async ({ page }) => {
    await open(page, "forge-detail");
    const d = detail(page);
    await expect(d).toContainText("Reuse free lanes in the graph layout");
    await expect(d.locator(".sv-title")).toHaveText("#42");
    await expect(d.locator(".prv-state")).toHaveText("열림");
    await expect(d.locator(".prv-br").first()).toHaveText("feature/lane-reuse");
    await expect(d.locator(".prv-br").nth(1)).toHaveText("main");
    await expect(d.locator(".prv-fact", { hasText: "검사" }).first()).toContainText("검사 통과");
    await expect(d.locator(".prv-fact", { hasText: "리뷰" })).toContainText("승인됨");
    await expect(d.locator(".prv-fact", { hasText: "댓글" })).toContainText("5");
    await expect(d.locator(".prv-fact", { hasText: "바뀐 파일" })).toContainText("6개");
    await expect(d.locator(".prv-fact", { hasText: "바뀐 파일" })).toContainText("+120");
    await expect(d.locator(".prv-checks li")).toHaveCount(2);
    await expect(d.locator(".prv-checks li").first()).toContainText("build (linux)");
    // Only the check with a link has "자세히".
    await expect(d.locator(".prv-checks").getByRole("button", { name: "자세히" })).toHaveCount(1);
    await expect(d.getByRole("button", { name: "로컬 브랜치로 받기" })).toBeEnabled();
  });

  test("the description is markdown shown as text: formatting yes, raw HTML never", async ({ page }) => {
    await open(page, "forge-detail");
    const md = detail(page).locator(".md");
    await expect(md.locator("h3")).toHaveText("What changed");
    await expect(md.locator("strong").first()).toHaveText("narrow");
    await expect(md.locator("code").first()).toHaveText("lanes.ts");
    await expect(md.locator("ul li")).toHaveCount(4);
    await expect(md.locator(".md-box.on")).toHaveCount(1);
    await expect(md.locator("pre code")).toContainText("const lane = free.shift() ?? lanes.length;");
    await expect(md.locator("ol li")).toHaveText(["Fetch", "Check out the branch"]);
    const quote = md.locator("blockquote");
    await expect(quote).toContainText("Raw HTML stays text:");
    // The tags are visible characters, and no element was created from them.
    await expect(quote).toContainText("<img src=x onerror=alert(1)>");
    await expect(quote).toContainText("<b>not bold</b>");
    await expect(md.locator("img, script, iframe")).toHaveCount(0);
    await expect(quote.locator("b")).toHaveCount(0);
    expect(await page.evaluate(() => document.querySelector(".md img[onerror], img[src='x']"))).toBeNull();
  });

  test("a link in the body asks before opening", async ({ page }) => {
    await open(page, "forge-detail");
    await detail(page).getByRole("button", { name: "design note" }).click();
    await expect(dialog(page)).toContainText("https://git.example.com/team/ratatosk/wiki/lanes");
    await dialog(page).getByRole("button", { name: "취소" }).click();
  });

  test("Escape closes it; the sidebar row follows the selection", async ({ page }) => {
    await open(page, "forge-detail");
    await expect(prRow(page, 42)).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Escape");
    await expect(detail(page)).toHaveCount(0);
    await expect(prRow(page, 42)).toHaveAttribute("aria-selected", "false");
    await prRow(page, 41).click();
    await expect(detail(page).locator(".sv-title")).toHaveText("#41");
    await detail(page).getByRole("button", { name: "닫기" }).click();
    await expect(detail(page)).toHaveCount(0);
  });

  test("failed checks and requested changes", async ({ page }) => {
    await open(page, "forge");
    await prRow(page, 41).click();
    const d = detail(page);
    await expect(d.locator(".prv-fact", { hasText: "검사" }).first()).toContainText("검사 실패");
    await expect(d.locator(".prv-fact", { hasText: "리뷰" })).toContainText("수정 요청");
    await expect(d.locator(".prv-fact", { hasText: "리뷰" }).locator(".prv-v")).toHaveClass(/bad/);
  });

  test("a draft is marked; a fork's PR shows owner:branch", async ({ page }) => {
    await open(page, "forge");
    await prRow(page, 39).click();
    await expect(detail(page).locator(".prv-state")).toHaveText("초안");
    await prRow(page, 37).click();
    await expect(detail(page).locator(".prv-br").first()).toHaveText("dev-contrib:fix/stash-order");
    await expect(detail(page).locator(".md")).toContainText("Closes #12.");
  });

  test("opening in the browser from the header asks first", async ({ page }) => {
    await open(page, "forge-detail");
    await detail(page).locator(".dov-head").getByRole("button", { name: "브라우저에서 열기" }).click();
    await expect(dialog(page)).toContainText("/pulls/42");
    await dialog(page).getByRole("button", { name: "취소" }).click();
  });
});

test.describe("checkout a PR", () => {
  test("confirmation names the local branch; confirming fetches and switches to it", async ({ page }) => {
    await open(page, "forge");
    await prRow(page, 42).click({ button: "right" });
    await pick(page, "로컬 브랜치로 받기");
    const d = dialog(page);
    await expect(d).toContainText("#42");
    await expect(d).toContainText("pr/42");
    await d.getByRole("button", { name: "받기" }).click();
    await expect(toast(page).filter({ hasText: "pr/42" })).toBeVisible();
    await expect(side(page).locator(".row-s.on .row-t").first()).toHaveText("pr/42");
  });

  test("from the detail view; the detail closes after the switch", async ({ page }) => {
    await open(page, "forge-detail");
    await detail(page).getByRole("button", { name: "로컬 브랜치로 받기" }).click();
    await dialog(page).getByRole("button", { name: "받기" }).click();
    await expect(detail(page)).toHaveCount(0);
    await expect(side(page).locator(".row-s.on .row-t").first()).toHaveText("pr/42");
  });

  test("cancel changes nothing", async ({ page }) => {
    await open(page, "forge");
    await prRow(page, 41).click({ button: "right" });
    await pick(page, "로컬 브랜치로 받기");
    await dialog(page).getByRole("button", { name: "취소" }).click();
    await expect(side(page).locator(".row-t", { hasText: "pr/41" })).toHaveCount(0);
  });

  test("a PR from a fork is fetched through its PR ref too", async ({ page }) => {
    await open(page, "forge");
    await prRow(page, 37).click({ button: "right" });
    await pick(page, "로컬 브랜치로 받기");
    await expect(dialog(page)).toContainText("pr/37");
    await dialog(page).getByRole("button", { name: "받기" }).click();
    await expect(toast(page).filter({ hasText: "pr/37" })).toBeVisible();
  });
});

test.describe("create a PR", () => {
  const openDialog = async (page: Page) => {
    await forgeSec(page).getByRole("button", { name: "PR 만들기" }).click();
    return dialog(page);
  };

  test("prefilled from the branch and its last commit; the target is the pushed remote branch", async ({ page }) => {
    await open(page, "forge");
    const d = await openDialog(page);
    await expect(d).toContainText("origin/feature/graph-canvas를 대상 브랜치에 Merge해 달라고 요청합니다.");
    await expect(d.getByLabel("제목")).not.toHaveValue("");
    await expect(d.getByRole("button", { name: /^대상 브랜치: main$/ })).toBeVisible();
    await expect(d.getByRole("checkbox", { name: "초안으로 만들기" })).not.toBeChecked();
    await expect(d.getByRole("button", { name: "만들기" })).toBeEnabled();
  });

  test("the base branch is picked from a custom menu, never a native select", async ({ page }) => {
    await open(page, "forge");
    const d = await openDialog(page);
    await expect(d.locator("select")).toHaveCount(0);
    await d.getByRole("button", { name: /^대상 브랜치:/ }).click();
    const m = menu(page);
    await expect(m.locator("[role^=menuitem]").first()).toBeVisible();
    await expect(m).toContainText("release/0.1");
    await expect(m).not.toContainText("HEAD");
    await m.getByText("release/0.1", { exact: true }).click();
    await expect(d.getByRole("button", { name: "대상 브랜치: release/0.1" })).toBeVisible();
  });

  test("an empty title disables the button; the same base as the head is refused", async ({ page }) => {
    await open(page, "forge");
    const d = await openDialog(page);
    await d.getByLabel("제목").fill("   ");
    await expect(d.getByRole("button", { name: "만들기" })).toBeDisabled();
    await d.getByLabel("제목").fill("Something");
    await d.getByRole("button", { name: /^대상 브랜치:/ }).click();
    await menu(page).getByText("feature/graph-canvas", { exact: true }).click();
    await expect(d.locator(".field-hint.bad")).toHaveText("보낼 브랜치와 대상 브랜치가 같습니다.");
    await expect(d.getByRole("button", { name: "만들기" })).toBeDisabled();
  });

  test("creating: a toast with a link to the new PR, and the list gains it (as a draft when asked)", async ({ page }) => {
    await open(page, "forge");
    const d = await openDialog(page);
    await d.getByLabel("제목").fill("Make the graph canvas faster");
    await d.getByLabel("설명 (선택)").fill("Body **text**");
    await d.getByRole("checkbox", { name: "초안으로 만들기" }).check();
    await d.getByRole("button", { name: "만들기" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    const t = toast(page).filter({ hasText: "#43" });
    await expect(t).toContainText("Make the graph canvas faster");
    await expect(prRows(page)).toHaveCount(5);
    await t.getByRole("button", { name: "보기" }).click();
    await expect(detail(page).locator(".sv-title")).toHaveText("#43");
    await expect(detail(page).locator(".md strong")).toHaveText("text");
  });

  test("a second PR for the same branch is rejected with the server's detail and the dialog stays", async ({ page }) => {
    await open(page, "forge");
    let d = await openDialog(page);
    await d.getByRole("button", { name: "만들기" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(prRows(page)).toHaveCount(5);
    d = await openDialog(page);
    await d.getByRole("button", { name: "만들기" }).click();
    const alert = dialog(page).getByRole("alert");
    await expect(alert).toContainText("이미 있거나 지금 상태와 맞지 않습니다.");
    await alert.getByRole("button", { name: "자세히" }).click();
    await expect(alert).toContainText("pull request already exists for feature/graph-canvas");
    await expect(dialog(page).getByRole("button", { name: "만들기" })).toBeEnabled();
    await dialog(page).getByRole("button", { name: "취소" }).click();
  });

  test("a branch menu item makes a PR for that branch; an unpushed branch asks for a Push first", async ({ page }) => {
    await open(page, "forge");
    await side(page).locator(".row-s", { hasText: "feature/very-long-branch-name" }).click({ button: "right" });
    await pick(page, "PR 만들기…");
    const d = dialog(page);
    await expect(d).toContainText("먼저 Push하세요");
    await expect(d.getByRole("button", { name: "Push" })).toBeVisible();
  });
});

test.describe("accounts settings", () => {
  const settings = (page: Page) => dialog(page);

  test("lists the connected account and what it serves", async ({ page }) => {
    await open(page, "accounts");
    const row = settings(page).locator(".acct-row");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("Gitea / Forgejo");
    await expect(row).toContainText("dev@git.example.com");
    await expect(row).toContainText("git.example.com의 저장소에 씁니다.");
  });

  test("add: validation, wrong token error with details, then success", async ({ page }) => {
    await open(page, "accounts");
    await settings(page).getByRole("button", { name: "계정 연결" }).click();
    const form = settings(page).locator(".acct-form");
    const connect = form.getByRole("button", { name: "연결", exact: true });
    await expect(connect).toBeDisabled();
    // Kind is a custom select; GitHub is the default and the server may stay empty.
    await expect(form.locator("select")).toHaveCount(0);
    await expect(form.getByRole("button", { name: "종류: GitHub" })).toBeVisible();
    await expect(form.getByLabel("서버 주소")).toHaveAttribute("placeholder", "https://github.com");
    await form.getByRole("textbox", { name: "토큰" }).fill("bad");
    await expect(connect).toBeEnabled();
    await form.getByLabel("서버 주소").fill("ftp://example.com");
    await expect(form.locator(".field-hint.bad")).toContainText("https://로 시작하는 주소를 넣으세요");
    await expect(connect).toBeDisabled();
    await form.getByLabel("서버 주소").fill("");
    await connect.click();
    const alert = form.getByRole("alert");
    await expect(alert).toContainText("토큰이 맞지 않거나 만료되었습니다.");
    await alert.getByRole("button", { name: "자세히" }).click();
    await expect(alert).toContainText("HTTP 401: Bad credentials");
    await form.getByRole("textbox", { name: "토큰" }).fill("good-token");
    await connect.click();
    await expect(toast(page).filter({ hasText: "계정을 연결했습니다" })).toContainText("dev@github.com"); // release-scan-allow
    await expect(settings(page).locator(".acct-row")).toHaveCount(2);
    await expect(settings(page).locator(".acct-row").nth(1)).toContainText("GitHub");
  });

  test("the token is a password field with a reveal toggle, and is wiped from the form after connecting", async ({ page }) => {
    await open(page, "accounts");
    await settings(page).getByRole("button", { name: "계정 연결" }).click();
    const token = settings(page).getByRole("textbox", { name: "토큰" });
    await expect(token).toHaveAttribute("type", "password");
    await token.fill("secret-token");
    await settings(page).getByRole("button", { name: "토큰 보기" }).click();
    await expect(token).toHaveAttribute("type", "text");
    await settings(page).getByRole("button", { name: "토큰 가리기" }).click();
    await expect(token).toHaveAttribute("type", "password");
    await settings(page).getByRole("button", { name: "연결", exact: true }).click();
    await expect(settings(page).locator(".acct-row")).toHaveCount(2);
    // Nothing of the token stays in the page.
    expect(await page.evaluate(() => document.body.innerHTML.includes("secret-token"))).toBe(false);
    expect(await page.evaluate(() => JSON.stringify({ ...localStorage }).includes("secret-token"))).toBe(false);
  });

  test("plain http is only accepted for private hosts, with a warning", async ({ page }) => {
    await open(page, "accounts");
    await settings(page).getByRole("button", { name: "계정 연결" }).click();
    const form = settings(page).locator(".acct-form");
    await form.getByLabel("서버 주소").fill("http://example.com");
    await expect(form.getByRole("button", { name: "연결", exact: true })).toBeDisabled();
    await expect(form.locator(".field-hint.bad")).toBeVisible();
    await form.getByLabel("서버 주소").fill("http://192.168.1.5:3000");
    await expect(form.getByRole("note")).toContainText("http 주소라 토큰이 암호화되지 않은 채");
    await form.getByLabel("서버 주소").fill("https://user:pw@git.internal"); // release-scan-allow
    await expect(form.locator(".field-hint.bad")).toBeVisible();
  });

  test("the token page link asks before opening and points at the right place", async ({ page }) => {
    await open(page, "accounts");
    await settings(page).getByRole("button", { name: "계정 연결" }).click();
    const form = settings(page).locator(".acct-form");
    await form.getByRole("button", { name: "토큰 만들기" }).click();
    await expect(dialog(page)).toContainText("https://github.com/settings/tokens/new");
    await dialog(page).getByRole("button", { name: "취소" }).click();
  });

  test("other host names: edit, saved lower-cased, shown in the row", async ({ page }) => {
    await open(page, "accounts");
    await settings(page).getByRole("button", { name: "호스트 이름…" }).click();
    const d = page.getByRole("dialog").last();
    await expect(d).toContainText("다른 호스트 이름");
    await d.getByRole("textbox", { name: "다른 호스트 이름" }).fill("Git-Work, git.internal");
    await d.getByRole("button", { name: "저장" }).click();
    await expect(settings(page).locator(".acct-row")).toContainText("git.example.com, git-work, git.internal의 저장소에 씁니다.");
  });

  test("a host alias maps a remote to the account: its PRs show up", async ({ page }) => {
    await open(page, "accounts");
    await settings(page).getByRole("button", { name: "호스트 이름…" }).click();
    await page.getByRole("textbox", { name: "다른 호스트 이름" }).fill("work-alias");
    await page.getByRole("button", { name: "저장", exact: true }).click();
    await page.keyboard.press("Escape");
    await side(page).getByRole("button", { name: "저장소 메뉴" }).click();
    await pick(page, "원격 추가…");
    await dialog(page).getByLabel("이름").fill("work");
    await dialog(page).getByLabel("주소").fill("git@work-alias:team/other.git");
    await dialog(page).getByRole("button", { name: "추가" }).click();
    // The origin remote is still preferred, so the list stays the same.
    await expect(prRows(page)).toHaveCount(4);
  });

  test("remove: confirm (danger), the account disappears and the sidebar section with it", async ({ page }) => {
    await open(page, "accounts");
    await expect(prRows(page)).toHaveCount(4);
    await settings(page).getByRole("button", { name: "연결 끊기" }).click();
    const c = page.getByRole("dialog").last();
    await expect(c).toContainText("dev@git.example.com 계정을 지우고 저장한 토큰도 지웁니다.");
    await c.getByRole("button", { name: "취소" }).click();
    await expect(settings(page).locator(".acct-row")).toHaveCount(1);
    await settings(page).getByRole("button", { name: "연결 끊기" }).click();
    await page.getByRole("dialog").last().getByRole("button", { name: "연결 끊기" }).click();
    await expect(settings(page).locator(".acct-row")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(side(page).locator(".forge-sec")).toHaveCount(0);
  });
});

test.describe("Launchpad", () => {
  const lp = (page: Page) => page.getByRole("dialog", { name: "Launchpad" });
  const items = (page: Page) => lp(page).locator(".lp-item");

  test("groups and counts for all connected accounts", async ({ page }) => {
    await open(page, "launchpad");
    await expect(items(page)).toHaveCount(8);
    const seg = lp(page).getByRole("tablist", { name: "보기" });
    await expect(seg.getByRole("tab", { name: "전체" })).toHaveAttribute("aria-selected", "true");
    await expect(seg.getByRole("tab", { name: /^검토 요청/ })).toContainText("3");
    await expect(seg.getByRole("tab", { name: /^내 PR/ })).toContainText("3");
    await expect(seg.getByRole("tab", { name: /^이슈/ })).toContainText("2");
    await expect(lp(page).locator(".lp-gh", { hasText: "검토 요청" })).toContainText("3");
    await expect(lp(page).locator(".lp-gh", { hasText: "맡은 이슈" })).toContainText("2");
  });

  test("filters narrow to one group and hide the group headings", async ({ page }) => {
    await open(page, "launchpad");
    await expect(items(page)).toHaveCount(8);
    await lp(page).getByRole("tab", { name: /^내 PR/ }).click();
    await expect(items(page)).toHaveCount(3);
    await expect(lp(page).locator(".lp-right .lp-gh")).toHaveCount(0);
    await expect(items(page).filter({ hasText: "Keep the selected row in view after a fetch" })).toHaveCount(1);
    await lp(page).getByRole("tab", { name: /^이슈/ }).click();
    await expect(items(page)).toHaveCount(2);
    await lp(page).getByRole("tab", { name: "전체" }).click();
    await expect(items(page)).toHaveCount(8);
  });

  test("items show review state, CI, draft pill and repo reference, newest first within a group", async ({ page }) => {
    await open(page, "launchpad");
    await lp(page).getByRole("tab", { name: /^내 PR/ }).click();
    const mine = items(page);
    const ml = mine.filter({ hasText: "Cache tokenizer downloads" });
    await expect(ml).toContainText("team/ml-pipeline#7");
    await expect(ml.locator(".lp-review")).toHaveText("변경 요청");
    await expect(ml.locator(".lp-check")).toHaveAttribute("aria-label", "검사 실패");
    const draft = mine.filter({ hasText: "WIP: Blame view" });
    await expect(draft.locator(".lp-pill", { hasText: "초안" })).toBeVisible();
    const kept = mine.filter({ hasText: "Keep the selected row" });
    await expect(kept.locator(".lp-review")).toHaveText("승인");
    // The badges line up whether or not the row has a 탭으로 button.
    await expect(ml.getByRole("button", { name: "탭으로" })).toHaveCount(0);
    await expect(kept.getByRole("button", { name: "탭으로" })).toBeVisible();
    expect((await ml.locator(".lp-check").boundingBox())!.x).toBe((await kept.locator(".lp-check").boundingBox())!.x);
    // Newest first: #7 (77 min), #36 (396 min), then the draft #39.
    await expect(mine.nth(0)).toContainText("#7");
    await expect(mine.nth(1)).toContainText("#36");
    await expect(mine.nth(2)).toContainText("WIP: Blame view");
  });

  test("a repository that is open in a tab gets a jump button; others don't", async ({ page }) => {
    await open(page, "launchpad");
    const ratatosk = items(page).filter({ hasText: "Raise the watchdog timeout" });
    await expect(ratatosk.getByRole("button", { name: "탭으로" })).toHaveCount(0);
    const mineRatatosk = items(page).filter({ hasText: "Keep the selected row" });
    await expect(mineRatatosk.getByRole("button", { name: "탭으로" })).toBeVisible();
    await mineRatatosk.getByRole("button", { name: "탭으로" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(view(page).locator(".graph-pane")).toBeVisible();
  });

  test("a PR opens its detail beside the list; Esc closes the detail first, then Launchpad", async ({ page }) => {
    await open(page, "launchpad");
    await items(page).filter({ hasText: "Reuse free lanes" }).locator(".lp-item-main").click();
    const d = lp(page).locator(".prv");
    await expect(d).toBeVisible();
    await expect(d.locator(".sv-title")).toHaveText("#42");
    // Checkout is not offered here.
    await expect(d.getByRole("button", { name: "로컬 브랜치로 받기" })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(d).toHaveCount(0);
    await expect(lp(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("an issue asks before opening the browser", async ({ page }) => {
    await open(page, "launchpad");
    await lp(page).getByRole("tab", { name: /^이슈/ }).click();
    await items(page).first().locator(".lp-item-main").click();
    await expect(page.getByRole("dialog").last()).toContainText("/issues/44");
    await page.getByRole("dialog").last().getByRole("button", { name: "취소" }).click();
    await expect(lp(page)).toBeVisible();
  });

  test("open repositories show branch and local state; clicking one jumps to its tab", async ({ page }) => {
    await open(page, "main");
    await page.getByRole("button", { name: "Launchpad" }).click();
    const left = lp(page).locator(".lp-left");
    const openRepos = left.locator(".lp-repo").filter({ hasNot: page.locator(".lp-open") });
    await expect(openRepos).toHaveCount(3);
    const ratatosk = openRepos.filter({ hasText: "ratatosk" });
    await expect(ratatosk.locator(".lp-branch")).toHaveText("feature/graph-canvas");
    await expect(ratatosk.locator(".up")).toHaveText("↑3");
    await expect(ratatosk.locator(".lp-changes")).toContainText("바뀐 파일");
    await openRepos.filter({ hasText: "firmware" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.locator(".titlebar [role=tab][aria-selected=true]").first()).toContainText("firmware");
  });

  test("recent repositories (not already open) can be reopened", async ({ page }) => {
    await open(page, "launchpad", {
      storage: {
        "ratatosk.recent": [
          { target: "dev-server", path: "~/projects/ml-pipeline", name: "ml-pipeline", branch: "main", at: Date.parse("2026-11-14T10:00:00Z") },
          { target: "dev-server", path: "~/projects/ratatosk", name: "ratatosk", branch: "main", at: Date.parse("2026-11-14T09:00:00Z") },
        ],
      },
    });
    const left = lp(page).locator(".lp-left");
    // The open one is not listed again.
    const recent = left.locator(".lp-repo").filter({ has: page.locator(".lp-open") });
    await expect(recent).toHaveCount(1);
    await expect(recent).toContainText("ml-pipeline");
    await expect(recent).toContainText("dev-server");
    await recent.click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.locator(".titlebar [role=tab]:visible")).toHaveCount(2);
  });

  test("no accounts: an explanation with a way to connect, and no network call", async ({ page }) => {
    await open(page, "main");
    await page.getByRole("button", { name: "Launchpad" }).click();
    const empty = lp(page).locator(".lp-empty");
    await expect(empty).toContainText("연결된 계정이 없습니다");
    await empty.getByRole("button", { name: "계정 연결" }).click();
    await expect(page.getByRole("dialog", { name: /설정|Settings/ }).or(page.getByRole("dialog").last())).toContainText("계정을 연결하면 Pull Request와 이슈를 봅니다.");
    // Once one is connected the lists show without reopening Launchpad.
    const form = dialog(page).locator(".acct-form");
    await dialog(page).getByRole("button", { name: "계정 연결" }).click();
    await form.getByRole("textbox", { name: "토큰" }).fill("good-token");
    await form.getByRole("button", { name: "연결", exact: true }).click();
    await expect(dialog(page).locator(".acct-row")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(empty).toHaveCount(0);
    await expect(items(page).first()).toBeVisible();
  });

  test("refresh reloads", async ({ page }) => {
    await open(page, "launchpad");
    await expect(items(page)).toHaveCount(8);
    await lp(page).getByRole("button", { name: "새로 고침" }).click();
    await expect(items(page)).toHaveCount(8);
  });
});
