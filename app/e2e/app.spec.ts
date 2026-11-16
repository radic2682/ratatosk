// App-level behaviour: settings, tour, session restore, zoom, themes, i18n, shortcuts, palette,
// keyboard menus, Esc layers, IME, tabs, update card, side views and the offline banner.
import type { Page } from "@playwright/test";
import { dialog, expect, menu, mock, open, row, test, view, waitRepo } from "./fixtures";

/** Absolute graph dates: "11-14 20:59", or just the time for today. */
const ABS_TIME = /^(\d\d-\d\d )?\d\d:\d\d$/;

/** Reads a localStorage entry as parsed JSON (or null). */
const stored = (page: Page, key: string) =>
  page.evaluate((k) => {
    const v = localStorage.getItem(k);
    return v === null ? null : JSON.parse(v);
  }, key);

/** Picks `option` in the settings select named `label` (our own Select, never a native one). */
async function choose(page: Page, label: string, option: string | RegExp) {
  await dialog(page).getByRole("button", { name: new RegExp(`^${label}: `) }).click();
  await menu(page).getByRole("menuitemcheckbox", { name: option }).click();
}
const selectValue = (page: Page, label: string) => dialog(page).getByRole("button", { name: new RegExp(`^${label}: `) });
const section = (page: Page, name: string) => dialog(page).getByRole("tab", { name });

/** Reloads and waits for the repo (or the connect screen) so keys reach the app. */
async function reload(page: Page, to: "repo" | "connect" = "repo") {
  await page.reload();
  if (to === "repo") await waitRepo(page);
  else await expect(page.getByRole("heading", { name: "서버에 연결" })).toBeVisible();
}

/** Title-bar tabs (every tab view renders its own bar; look at the visible one). */
const tabs = (page: Page) => page.locator(".tabview:not([hidden]) .titlebar .tab");

async function openSettings(page: Page, name = "일반") {
  await page.keyboard.press("Control+,");
  await expect(dialog(page)).toContainText("설정", { timeout: 20_000 });
  if (name !== "일반") await section(page, name).click();
  await expect(section(page, name)).toHaveAttribute("aria-selected", "true");
}

test.describe("settings", () => {
  test("opens from Ctrl+, and the gear menu; arrows move between sections; Esc closes", async ({ page }) => {
    await open(page, "main");
    await openSettings(page);
    const tabs = dialog(page).getByRole("tab");
    await expect(tabs).toHaveText(["일반", "그래프", "커밋", "계정", "AI", "정보"]);
    await section(page, "일반").focus();
    await page.keyboard.press("ArrowDown");
    await expect(section(page, "그래프")).toBeFocused();
    await expect(section(page, "그래프")).toHaveAttribute("aria-selected", "true");
    await expect(dialog(page).getByRole("heading", { name: "그래프" })).toBeVisible();
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    await expect(section(page, "정보")).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    // The gear menu leads to the same dialog.
    await page.getByRole("button", { name: "설정과 정보" }).first().click();
    await page.getByRole("menuitem", { name: /^설정/ }).click();
    await expect(dialog(page)).toContainText("언어");
  });

  test("theme: each option sets data-theme and is remembered after reload", async ({ page }) => {
    await open(page, "main");
    await openSettings(page);
    await expect(selectValue(page, "테마")).toContainText("시스템 설정");
    await choose(page, "테마", "어둡게");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await choose(page, "테마", "밝게");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await choose(page, "테마", "어둡게");
    expect(await stored(page, "ratatosk.theme")).toBe("dark");
    await reload(page);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await openSettings(page);
    await expect(selectValue(page, "테마")).toContainText("어둡게");
    await choose(page, "테마", "시스템 설정");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  });

  test("zoom: select and the gear menu chips agree, and survive reload", async ({ page }) => {
    await open(page, "main");
    await openSettings(page);
    await expect(selectValue(page, "화면 크기")).toContainText("100%");
    await choose(page, "화면 크기", "125%");
    expect(await stored(page, "ratatosk.zoom")).toBe(1.25);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "설정과 정보" }).first().click();
    await expect(page.getByRole("menuitemradio", { name: "125%" })).toHaveAttribute("aria-checked", "true");
    await page.getByRole("menuitemradio", { name: "90%" }).click();
    expect(await stored(page, "ratatosk.zoom")).toBe(0.9);
    await reload(page);
    await openSettings(page);
    await expect(selectValue(page, "화면 크기")).toContainText("90%");
  });

  test("connect mode default shows as the checked item of a host's menu", async ({ page }) => {
    await open(page, null);
    await page.keyboard.press("Control+,");
    await expect(selectValue(page, "기본 연결 방식")).toContainText("자동");
    await selectValue(page, "기본 연결 방식").click();
    await menu(page).getByRole("menuitemcheckbox").nth(2).click();
    expect((await stored(page, "ratatosk.prefs")).connectMode).toBe("agentless");
    await reload(page, "connect");
    await page.keyboard.press("Control+,");
    await expect(selectValue(page, "기본 연결 방식")).not.toContainText("자동");
    await page.keyboard.press("Escape");
    await page.locator(".host-row", { hasText: "dev-server" }).getByRole("button", { name: "연결 방식" }).click();
    const checked = menu(page).locator("[aria-checked=true]");
    await expect(checked).toHaveCount(1);
    await expect(checked).not.toContainText("자동");
  });

  test("auto-fetch interval is remembered", async ({ page }) => {
    await open(page, "main");
    await openSettings(page);
    // On by default, every 5 minutes.
    await expect(selectValue(page, "자동 Fetch")).toContainText("5분마다");
    await choose(page, "자동 Fetch", "15분마다");
    expect(await stored(page, "ratatosk.autoFetchMin")).toBe(15);
    await reload(page);
    await openSettings(page);
    await expect(selectValue(page, "자동 Fetch")).toContainText("15분마다");
  });

  test("default pull mode shows in the toolbar's Pull menu", async ({ page }) => {
    await open(page, "main");
    await openSettings(page);
    await selectValue(page, "기본 Pull 방식").click();
    const options = await menu(page).getByRole("menuitemcheckbox").allInnerTexts();
    expect(options).toHaveLength(4);
    await menu(page).getByRole("menuitemcheckbox").nth(3).click();
    expect((await stored(page, "ratatosk.prefs")).defaultPull).toBe("rebase");
    await page.keyboard.press("Escape");
    await view(page).getByRole("button", { name: "Pull 방식" }).click();
    await expect(menu(page).locator("[aria-checked=true]")).toHaveCount(1);
    await expect(menu(page).locator("[aria-checked=true]")).toContainText(options[3].trim());
  });

  test("restore-session switch is remembered", async ({ page }) => {
    await open(page, "main");
    await openSettings(page);
    const sw = dialog(page).getByRole("switch", { name: "지난 탭 다시 열기" });
    await expect(sw).toBeChecked();
    await sw.click();
    await expect(sw).not.toBeChecked();
    expect((await stored(page, "ratatosk.prefs")).restoreSession).toBe(false);
    await reload(page);
    await openSettings(page);
    await expect(dialog(page).getByRole("switch", { name: "지난 탭 다시 열기" })).not.toBeChecked();
  });

  test("graph options: order, date format and the SHA column change the graph", async ({ page }) => {
    await page.setViewportSize({ width: 1900, height: 900 });
    await open(page, "main");
    const dates = () => view(page).locator(".grow .c-date");
    await expect(dates().nth(1)).toHaveText(/전|어제/);
    await expect(view(page).locator(".grow .c-sha").nth(1)).toBeVisible();
    await openSettings(page, "그래프");
    await choose(page, "날짜 표시", /날짜와 시각/);
    await expect(dates().nth(1)).toHaveText(ABS_TIME);
    await dialog(page).getByRole("switch", { name: "SHA 칸 보이기" }).click();
    expect((await stored(page, "ratatosk.prefs")).showSha).toBe(false);
    await expect(view(page).locator(".grow .c-sha")).toHaveCount(0);
    await selectValue(page, "그래프 순서").click();
    await menu(page).getByRole("menuitemcheckbox").nth(1).click();
    expect((await stored(page, "ratatosk.prefs")).graphOrder).toBe("commitDate");
    await page.keyboard.press("Escape");
    await expect(view(page).locator(".ghead-btn")).not.toHaveAttribute("data-tip", "그래프 순서: 브랜치별");
    await reload(page);
    await expect(dates().nth(1)).toHaveText(ABS_TIME);
    await expect(view(page).locator(".grow .c-sha")).toHaveCount(0);
  });

  test("profile photos: off by default with no Gravatar request; the choice is remembered", async ({ page }) => {
    const asked: string[] = [];
    await page.route(/gravatar\.com/, (r) => {
      asked.push(r.request().url());
      return r.fulfill({ status: 404 });
    });
    await open(page, "main");
    expect(asked).toHaveLength(0);
    await openSettings(page, "그래프");
    await expect(selectValue(page, "프로필 사진")).toContainText("끄기");
    await choose(page, "프로필 사진", /^Gravatar$/);
    expect(await stored(page, "ratatosk.avatars")).toBe("gravatar");
    await page.keyboard.press("Escape");
    await reload(page);
    await openSettings(page, "그래프");
    await expect(selectValue(page, "프로필 사진")).toContainText("Gravatar");
  });

  test("commit section: Signed-off-by starts ticked in the commit box", async ({ page }) => {
    await open(page, "main");
    await openSettings(page, "커밋");
    const sw = dialog(page).getByRole("switch", { name: "Signed-off-by 붙이기" });
    await expect(sw).not.toBeChecked();
    await sw.click();
    expect((await stored(page, "ratatosk.prefs")).signOff).toBe(true);
    await page.keyboard.press("Escape");
    await reload(page);
    await view(page).getByRole("button", { name: "커밋 옵션" }).click();
    await expect(view(page).getByRole("checkbox", { name: "Signed-off-by 붙이기" })).toBeChecked();
  });

  test("accounts and AI sections just open", async ({ page }) => {
    await open(page, "main");
    await openSettings(page, "계정");
    await expect(dialog(page).getByRole("heading", { name: "계정" })).toBeVisible();
    await expect(dialog(page).locator(".set-body")).not.toBeEmpty();
    await section(page, "AI").click();
    await expect(dialog(page).getByRole("heading", { name: "AI" })).toBeVisible();
    await expect(dialog(page).locator(".set-body")).not.toBeEmpty();
  });

  test("about: version, update check (up to date), copy diagnostics, GitHub link asks first", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await open(page, "about", { waitFor: "none" });
    const d = dialog(page);
    await expect(d.getByRole("tab", { name: "정보" })).toHaveAttribute("aria-selected", "true");
    await expect(d).toContainText(/버전 \d+\.\d+\.\d+/);
    await d.getByRole("button", { name: "업데이트 확인" }).click();
    await expect(page.locator(".toast")).toContainText("최신 버전입니다");
    await d.getByRole("button", { name: "진단 정보 복사" }).click();
    await expect(page.locator(".toast").last()).toContainText("진단 정보를 복사했습니다");
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    expect(clip.length).toBeGreaterThan(10);
    await d.getByRole("button", { name: "GitHub에서 보기" }).click();
    await expect(page.getByRole("dialog").last()).toContainText("브라우저에서 열기");
    await page.getByRole("dialog").last().getByRole("button", { name: "취소" }).click();
    await expect(d.getByRole("heading", { name: "함께 쓰는 오픈 소스" })).toBeVisible();
  });
});

test.describe("tour", () => {
  const card = (page: Page) => page.locator(".tour-card");
  const tourState = (page: Page) => stored(page, "ratatosk.tour");

  test("starts by itself on the first run (connect screen), next/back, finishes without being dismissed", async ({ page }) => {
    await open(page, "tour-connect", { noTour: false, waitFor: "connect" });
    await expect(card(page)).toBeVisible({ timeout: 10_000 });
    const count = card(page).locator(".tour-count");
    await expect(count).toHaveText(/^1 \/ \d+$/);
    await expect(card(page).getByRole("button", { name: "이전" })).toHaveCount(0);
    await expect(card(page)).toContainText("서버에 연결");
    await card(page).getByRole("button", { name: "다음" }).click();
    await expect(count).toHaveText(/^2 \/ /);
    await card(page).getByRole("button", { name: "이전" }).click();
    await expect(count).toHaveText(/^1 \/ /);
    await page.keyboard.press("ArrowRight");
    await expect(count).toHaveText(/^2 \/ /);
    await page.keyboard.press("ArrowLeft");
    await expect(count).toHaveText(/^1 \/ /);
    // Clicks on the dimmed page are swallowed: the host row behind the card does not connect.
    await page.mouse.click(700, 500);
    await expect(card(page)).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "연결하는 중" })).toHaveCount(0);
    // Walk to the end: the last button finishes the tour.
    for (let i = 0; i < 10 && (await card(page).getByRole("button", { name: "마치기" }).count()) === 0; i++) {
      await card(page).getByRole("button", { name: "다음" }).click();
    }
    await card(page).getByRole("button", { name: "마치기" }).click();
    await expect(card(page)).toHaveCount(0);
    const st = await tourState(page);
    expect(st.seen).toContain("hosts");
    expect(st.dismissed).toBe(false);
  });

  test("skip (Esc) dismisses it for good: no restart after reload", async ({ page }) => {
    await open(page, "tour-connect", { noTour: false, waitFor: "connect" });
    await expect(card(page)).toBeVisible({ timeout: 10_000 });
    await page.keyboard.press("Escape");
    await expect(card(page)).toHaveCount(0);
    expect((await tourState(page)).dismissed).toBe(true);
    await reload(page, "connect");
    await page.waitForTimeout(2500);
    await expect(card(page)).toHaveCount(0);
  });

  test("close button skips too", async ({ page }) => {
    await open(page, "tour-connect", { noTour: false, waitFor: "connect" });
    await expect(card(page)).toBeVisible({ timeout: 10_000 });
    await card(page).getByRole("button", { name: "안내 닫기" }).click();
    await expect(card(page)).toHaveCount(0);
    expect((await tourState(page)).dismissed).toBe(true);
  });

  test("manual from the gear menu works even after it was dismissed, and walks the repo steps", async ({ page }) => {
    await open(page, "tour", { waitFor: "repo", storage: { "ratatosk.tour": { seen: ["hosts"], dismissed: true } }, noTour: false });
    await expect(card(page)).toHaveCount(0);
    await page.getByRole("button", { name: "설정과 정보" }).first().click();
    await page.getByRole("menuitem", { name: "화면 안내 다시 보기" }).click();
    await expect(card(page)).toBeVisible();
    await expect(card(page)).toContainText("커밋 그래프");
    const titles: string[] = [];
    for (let i = 0; i < 10; i++) {
      titles.push((await card(page).locator(".tour-title").innerText()).trim());
      if ((await card(page).getByRole("button", { name: "마치기" }).count()) > 0) break;
      await page.keyboard.press("Enter");
    }
    expect(titles).toEqual(expect.arrayContaining(["커밋 그래프", "작업 중인 변경", "커밋", "메뉴와 명령 찾기"]));
    // Ctrl+P is held back while the tour is up.
    await page.keyboard.press("Control+p");
    await expect(page.locator(".palette")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(card(page)).toHaveCount(0);
  });

  test("repo steps show once when a repo opens on a first run", async ({ page }) => {
    await open(page, "tour", { noTour: false, waitFor: "repo" });
    await expect(card(page)).toBeVisible({ timeout: 10_000 });
    await expect(card(page).locator(".tour-title")).toHaveText("커밋 그래프");
  });
});

test.describe("session restore", () => {
  test("offer lists the tabs; 다시 열기 reopens the active one and the rest wait for a click", async ({ page }) => {
    await open(page, "restore", { waitFor: "connect" });
    const offer = page.getByRole("region", { name: "지난 탭" });
    await expect(offer).toContainText("지난번에 열어 둔 탭 3개");
    await expect(offer).toContainText("ratatosk");
    await offer.getByRole("button", { name: "다시 열기" }).click();
    await expect(tabs(page)).toHaveCount(3);
    await waitRepo(page);
    // Second tab is a placeholder until clicked.
    await tabs(page).filter({ hasText: "ml-pipeline" }).click();
    const restore = page.locator(".tabview:not([hidden]) .restore");
    await expect(restore).toContainText("ml-pipeline");
    await expect(restore).toContainText("다시 연결하려면 누르세요");
    await restore.click();
    await waitRepo(page);
  });

  test("restore placeholder: 다른 서버에 연결 forgets the tab's server", async ({ page }) => {
    await open(page, "restore", { waitFor: "connect" });
    await page.getByRole("region", { name: "지난 탭" }).getByRole("button", { name: "다시 열기" }).click();
    await waitRepo(page);
    await tabs(page).filter({ hasText: "ml-pipeline" }).click();
    await page.getByRole("button", { name: "다른 서버에 연결" }).click();
    await expect(page.getByRole("heading", { name: "서버에 연결" })).toBeVisible();
  });

  test("닫기 forgets the offer for good", async ({ page }) => {
    await open(page, "restore", { waitFor: "connect" });
    await page.getByRole("region", { name: "지난 탭" }).getByRole("button", { name: "닫기" }).click();
    await expect(page.getByRole("region", { name: "지난 탭" })).toHaveCount(0);
  });

  test("with the preference on, a reload offers the tabs that were open; 닫기 forgets them", async ({ page }) => {
    await open(page, null);
    await page.locator(".host-row", { hasText: "dev-server" }).click();
    await expect(page.locator(".picker")).toBeVisible();
    await reload(page, "connect");
    const offer = page.getByRole("region", { name: "지난 탭" });
    await expect(offer).toContainText("지난번에 열어 둔 탭 1개");
    await offer.getByRole("button", { name: "닫기" }).click();
    await reload(page, "connect");
    await expect(page.getByRole("region", { name: "지난 탭" })).toHaveCount(0);
  });

  test("with the preference off nothing is remembered", async ({ page }) => {
    await open(page, null, { storage: { "ratatosk.prefs": { restoreSession: false } } });
    await page.locator(".host-row", { hasText: "dev-server" }).click();
    await expect(page.locator(".picker")).toBeVisible();
    await reload(page, "connect");
    await expect(page.getByRole("region", { name: "지난 탭" })).toHaveCount(0);
  });
});

test.describe("example repo", () => {
  test("opens from the gear menu on the connect screen; says no server; never remembered", async ({ page }) => {
    await open(page, null);
    await page.getByRole("button", { name: "설정과 정보" }).first().click();
    await page.getByRole("menuitem", { name: "예제 저장소로 둘러보기" }).click();
    await waitRepo(page);
    await expect(page.locator(".side-host")).toHaveAttribute("data-tip", /예제 저장소, 서버 없음/);
    await expect(tabs(page)).toHaveCount(1);
    expect(await stored(page, "ratatosk.session")).toBeNull();
  });
});

test.describe("zoom", () => {
  test("Ctrl+= / Ctrl+- / Ctrl+0 step through the levels and clamp at the ends", async ({ page }) => {
    await open(page, "main");
    const z = () => stored(page, "ratatosk.zoom");
    await page.keyboard.press("Control+=");
    expect(await z()).toBe(1.1);
    await page.keyboard.press("Control+=");
    expect(await z()).toBe(1.25);
    await page.keyboard.press("Control+-");
    await page.keyboard.press("Control+-");
    await page.keyboard.press("Control+-");
    expect(await z()).toBe(0.9);
    await page.keyboard.press("Control+0");
    expect(await z()).toBe(1);
    for (let i = 0; i < 8; i++) await page.keyboard.press("Control+=");
    expect(await z()).toBe(1.5);
    for (let i = 0; i < 10; i++) await page.keyboard.press("Control+-");
    expect(await z()).toBe(0.8);
  });

  test("the status bar zoom chip follows the level and opens the level menu", async ({ page }) => {
    await open(page, "main");
    const chip = view(page).getByRole("button", { name: /^화면 크기/ }).or(view(page).locator(".statusbar *").filter({ hasText: /^\d+%$/ })).first();
    await expect(chip).toHaveText("100%");
    await page.keyboard.press("Control+=");
    await expect(chip).toHaveText("110%");
    await chip.click();
    await expect(menu(page).locator("[aria-checked=true]")).toContainText("110%");
    await menu(page).getByRole("menuitemcheckbox", { name: /^100%/ }).click();
    await expect(chip).toHaveText("100%");
  });
});

const KOREAN = /[가-힣]/;

/** Visible text and labels of controls outside remote data (graph, trees, file rows, tabs). */
async function koreanControls(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    const vis = (e: Element) => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== "hidden";
    };
    const data = ".grows, [role=tree] .row-t, .f, .tab, .restore, .picker .pick-name, .host-row, .recent, .host-name, .pick-t, .row-s, .hist, .bl";
    for (const e of document.querySelectorAll("button, [role=menuitem], [role=tab], a, input, label, h1, h2, h3")) {
      if (!vis(e) || e.closest(data)) continue;
      const txt = [(e as HTMLElement).innerText, e.getAttribute("aria-label"), e.getAttribute("data-tip"), e.getAttribute("placeholder")].filter(Boolean).join(" | ");
      if (/[가-힣]/.test(txt)) out.push(`${e.tagName.toLowerCase()}.${(e as HTMLElement).className}: ${txt.slice(0, 60)}`);
    }
    return out;
  });
}

async function setLanguage(page: Page, current: "한국어" | "English" | "시스템 설정" | "System", to: string) {
  await page.keyboard.press("Control+,");
  const label = current === "English" ? "Language" : "언어";
  const btn = dialog(page).getByRole("button", { name: new RegExp(`^${label}: `) });
  await btn.click({ timeout: 20_000 });
  await menu(page).getByRole("menuitemcheckbox", { name: to }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
}

test.describe("language", () => {
  test("English: connect screen and repo screen show English controls, nothing stays Korean", async ({ page }) => {
    await open(page, null);
    await setLanguage(page, "시스템 설정", "English");
    expect(await page.evaluate(() => localStorage.getItem("ratatosk.lang"))).toContain("en");
    await expect(page.getByRole("heading", { name: "Connect to a server" })).toBeVisible();
    await expect(page.locator("html, .app").first()).toBeVisible();
    await expect(page.locator(".app")).toHaveAttribute("lang", "en");
    expect(await koreanControls(page)).toEqual([]);
    // Prompts and the picker too.
    await page.getByRole("textbox", { name: "ssh address" }).fill("dev@new-host.example.com");
    await page.getByRole("textbox", { name: "ssh address" }).press("Enter");
    await expect(dialog(page)).toContainText("Unknown server");
    expect(await koreanControls(page)).toEqual([]);
    await dialog(page).getByRole("button", { name: "Connect" }).click();
    await expect(page.locator(".picker")).toBeVisible();
    expect(await koreanControls(page)).toEqual([]);
  });

  test("English repo view: toolbar, panels, menus, palette and dialogs have no Korean controls", async ({ page }) => {
    await open(page, "main", { storage: { "ratatosk.lang": "en" } });
    await expect(view(page).getByRole("tab", { name: "Working changes" })).toBeVisible();
    expect(await koreanControls(page)).toEqual([]);
    await page.keyboard.press("Control+/");
    await expect(dialog(page)).toContainText("Keyboard shortcuts");
    expect(await dialog(page).innerText()).not.toMatch(KOREAN);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Control+p");
    await expect(page.getByRole("dialog", { name: "Commands" })).toBeVisible();
    expect(await page.locator(".palette").innerText()).not.toMatch(/[가-힣]/);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Control+,");
    for (const name of ["General", "Graph", "Commit", "Accounts", "AI", "About"]) {
      await section(page, name).click();
      const bad = (await dialog(page).innerText()).match(/[가-힣]+/g);
      expect(bad, `Korean in settings/${name}`).toBeNull();
    }
  });

  test("switching language keeps the repo, tabs, selected commit and the commit draft", async ({ page }) => {
    await open(page, "main");
    const values = () => view(page).locator("input, textarea").evaluateAll((els) => els.map((e) => (e as HTMLInputElement).value));
    // Working changes are showing: type a draft, then switch.
    await view(page).getByPlaceholder("커밋 메시지").fill("임시 초안 draft");
    expect(await values()).toContain("임시 초안 draft");
    await setLanguage(page, "시스템 설정", "English");
    await expect(view(page).getByRole("tab", { name: "Working changes" })).toBeVisible();
    expect(await values()).toContain("임시 초안 draft");
    // Pick a commit while in English, then switch back.
    await row(page, "첫 연결 화면 시안").click();
    await expect(row(page, "첫 연결 화면 시안")).toHaveClass(/sel/);
    await setLanguage(page, "English", "한국어");
    await expect(view(page).getByRole("tab", { name: "작업 중인 변경" })).toBeVisible();
    await expect(row(page, "첫 연결 화면 시안")).toHaveClass(/sel/);
    await expect(tabs(page)).toHaveCount(3);
    await view(page).getByRole("tab", { name: "작업 중인 변경" }).click();
    expect(await values()).toContain("임시 초안 draft");
  });
});

test.describe("shortcuts list and command palette", () => {
  test("Ctrl+/ lists the shortcuts; Esc and 확인 close it", async ({ page }) => {
    await open(page, "main");
    await page.keyboard.press("Control+/");
    const d = dialog(page);
    await expect(d).toContainText("단축키");
    await expect(d.locator("tbody tr")).toHaveCount(18);
    await expect(d.locator("tr", { hasText: "새 탭" }).locator("kbd")).toHaveText(["Ctrl", "T"].length ? /Ctrl T/ : "");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.keyboard.press("Control+/");
    await dialog(page).getByRole("button", { name: "확인" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("palette: opens with Ctrl+P, filters by every word, arrows move, empty state, Esc returns focus", async ({ page }) => {
    await open(page, "main");
    await view(page).getByRole("textbox", { name: "커밋 검색" }).focus();
    await page.keyboard.press("Control+p");
    const pal = page.getByRole("dialog", { name: "명령" });
    const input = pal.getByRole("textbox", { name: "명령 찾기" });
    await expect(input).toBeFocused();
    const all = await pal.getByRole("option").count();
    expect(all).toBeGreaterThan(15);
    await expect(pal.getByRole("option").first()).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("ArrowDown");
    await expect(pal.getByRole("option").nth(1)).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("ArrowUp");
    await expect(pal.getByRole("option").first()).toHaveAttribute("aria-selected", "true");
    await input.fill("화면 크기");
    await expect(pal.getByRole("option")).toHaveCount(6);
    await input.fill("zzzz");
    await expect(pal).toContainText("맞는 명령이 없습니다");
    await input.fill("stash 되살");
    await expect(pal.getByRole("option")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(pal).toHaveCount(0);
    await expect(view(page).getByRole("textbox", { name: "커밋 검색" })).toBeFocused();
  });

  test("palette commands: zoom, settings, shortcuts, new branch, working changes", async ({ page }) => {
    await open(page, "main");
    const run = async (q: string) => {
      await page.keyboard.press("Control+p");
      await page.getByRole("textbox", { name: "명령 찾기" }).fill(q);
      await page.keyboard.press("Enter");
      await expect(page.getByRole("dialog", { name: "명령" })).toHaveCount(0);
    };
    await run("화면 크기 125");
    expect(await stored(page, "ratatosk.zoom")).toBe(1.25);
    await run("화면 크기 100");
    await run("설정…");
    await expect(dialog(page)).toContainText("언어");
    await page.keyboard.press("Escape");
    await run("단축키");
    await expect(dialog(page)).toContainText("Ctrl");
    await page.keyboard.press("Escape");
    await run("새 브랜치");
    await expect(dialog(page)).toContainText("브랜치");
    await page.keyboard.press("Escape");
    await row(page, "첫 연결 화면 시안").click();
    await run("작업 중인 변경 보기");
    await expect(view(page).locator(".grow.wip")).toHaveClass(/sel/);
    await run("main으로 전환");
    await expect(dialog(page)).toBeVisible();
  });

  test("palette is not stacked on top of a dialog, and disabled commands do not run", async ({ page }) => {
    await open(page, "main");
    await page.keyboard.press("Control+/");
    await page.keyboard.press("Control+p");
    await expect(page.getByRole("dialog", { name: "명령" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Control+p");
    await page.getByRole("textbox", { name: "명령 찾기" }).fill("숨긴 브랜치");
    await expect(page.getByRole("option", { name: /숨긴 브랜치 모두 보이기/ })).toBeDisabled();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("dialog", { name: "명령" })).toBeVisible();
  });
});

test.describe("keyboard context menus", () => {
  const MENU_KEYS = ["Shift+F10", "ContextMenu"];
  for (const key of MENU_KEYS) {
    test(`graph row: ${key} opens the menu, arrows move .cur, Esc closes and focus returns`, async ({ page }) => {
      await open(page, "main");
      await row(page, "첫 연결 화면 시안").click();
      const grid = view(page).getByRole("grid", { name: "커밋 그래프" });
      await expect(grid).toBeFocused();
      await page.keyboard.press(key);
      await expect(menu(page)).toBeVisible();
      const items = menu(page).getByRole("menuitem");
      const first = menu(page).locator(".menu-i.cur");
      await expect(first).toHaveCount(1);
      const t0 = await first.innerText();
      await page.keyboard.press("ArrowDown");
      await expect(menu(page).locator(".menu-i.cur")).not.toHaveText(t0);
      await page.keyboard.press("ArrowUp");
      await expect(menu(page).locator(".menu-i.cur")).toHaveText(t0);
      await page.keyboard.press("End");
      await expect(menu(page).locator(".menu-i.cur")).toHaveCount(1);
      expect(await items.count()).toBeGreaterThan(3);
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);
      await expect(grid).toBeFocused();
      // The selection survives the menu.
      await expect(row(page, "첫 연결 화면 시안")).toHaveClass(/sel/);
    });
  }

  test("graph row menu: Enter runs the highlighted item", async ({ page }) => {
    await open(page, "main");
    await row(page, "첫 연결 화면 시안").click();
    await page.keyboard.press("Shift+F10");
    await expect(menu(page)).toBeVisible();
    await page.keyboard.press("Home");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menu")).toHaveCount(0);
  });

  test("changed file row: Shift+F10 opens its menu; Esc closes it and keeps focus on the row", async ({ page }) => {
    await open(page, "main");
    const f = view(page).locator(".f").first();
    await f.focus();
    await page.keyboard.press("Shift+F10");
    await expect(menu(page)).toBeVisible();
    await page.keyboard.press("ArrowDown");
    await expect(menu(page).locator(".menu-i.cur")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(f).toBeFocused();
  });

  test("sidebar branch: menu key opens the branch menu; Esc returns focus to the row", async ({ page }) => {
    await open(page, "main");
    const b = view(page).locator("[role=treeitem]", { hasText: "feature/search-21" }).first();
    await b.focus();
    await page.keyboard.press("Shift+F10");
    await expect(menu(page)).toBeVisible();
    await page.keyboard.press("ArrowDown");
    await expect(menu(page).locator(".menu-i.cur")).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(b).toBeFocused();
  });
});

test.describe("Esc", () => {
  test("closes one layer at a time: select menu, then settings dialog", async ({ page }) => {
    await open(page, "main");
    await openSettings(page);
    await selectValue(page, "테마").click();
    await expect(menu(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(dialog(page)).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("Esc in the palette closes only the palette; a dialog under it stays out of the way", async ({ page }) => {
    await open(page, "main");
    await row(page, "첫 연결 화면 시안").click();
    await page.keyboard.press("Control+p");
    await expect(page.getByRole("dialog", { name: "명령" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    // The commit stays selected: Esc was spent on the palette.
    await expect(row(page, "첫 연결 화면 시안")).toHaveClass(/sel/);
  });

  test("with nothing open, Esc clears the commit selection back to the working changes", async ({ page }) => {
    await open(page, "main");
    await row(page, "첫 연결 화면 시안").click();
    await expect(row(page, "첫 연결 화면 시안")).toHaveClass(/sel/);
    await expect(view(page).getByRole("tab", { name: "커밋 정보" })).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Escape");
    await expect(view(page).locator(".grow.wip")).toHaveClass(/sel/);
    await expect(row(page, "첫 연결 화면 시안")).not.toHaveClass(/sel/);
  });

  test("typing in a field: Esc does not clear the selection", async ({ page }) => {
    await open(page, "main");
    await row(page, "첫 연결 화면 시안").click();
    const search = view(page).getByRole("textbox", { name: "커밋 검색" });
    await search.focus();
    await page.keyboard.press("Escape");
    await expect(row(page, "첫 연결 화면 시안")).toHaveClass(/sel/);
  });

  test("a context menu over a side view closes first, then the side view", async ({ page }) => {
    await open(page, "history");
    const sv = page.getByRole("region", { name: "파일 기록" });
    await expect(sv).toBeVisible();
    await sv.locator(".hist").first().click({ button: "right" });
    if (await page.getByRole("menu").count()) {
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);
      await expect(sv).toBeVisible();
    }
    await sv.locator(".hist").first().focus();
    await page.keyboard.press("Escape");
    await expect(sv).toHaveCount(0);
  });
});

test.describe("IME composition", () => {
  /** Sends Enter the way an IME does when it confirms a candidate. */
  const composingEnter = (page: Page) =>
    page.evaluate(() => {
      const el = document.activeElement as HTMLElement;
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 229, isComposing: true, bubbles: true, cancelable: true }));
    });

  test("connect address: composing Enter does not connect, plain Enter does", async ({ page }) => {
    await open(page, null);
    const input = page.getByRole("textbox", { name: "ssh 주소" });
    await input.fill("dev@new-host.example.com");
    await composingEnter(page);
    await page.waitForTimeout(300);
    await expect(page.getByRole("status").filter({ hasText: "연결하는 중" })).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await input.press("Enter");
    await expect(dialog(page)).toContainText("처음 보는 서버");
  });

  test("palette: composing Enter and Esc do not run or close", async ({ page }) => {
    await open(page, "main");
    await page.keyboard.press("Control+p");
    const input = page.getByRole("textbox", { name: "명령 찾기" });
    await input.fill("설정…");
    await composingEnter(page);
    await page.evaluate(() => document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true })));
    await page.waitForTimeout(300);
    await expect(page.getByRole("dialog", { name: "명령" })).toBeVisible();
    await expect(page.getByRole("tab", { name: "정보", exact: true })).toHaveCount(0);
    await input.press("Enter");
    await expect(dialog(page)).toContainText("언어");
  });

  test("new-branch dialog: composing Enter does not create the branch", async ({ page }) => {
    await open(page, "main");
    await page.keyboard.press("Control+p");
    await page.getByRole("textbox", { name: "명령 찾기" }).fill("새 브랜치");
    await page.keyboard.press("Enter");
    const d = dialog(page);
    const name = d.getByRole("textbox").first();
    await name.fill("feature/ime-check");
    await composingEnter(page);
    await page.waitForTimeout(300);
    await expect(d).toBeVisible();
    await expect(view(page).locator("[role=treeitem]", { hasText: "feature/ime-check" })).toHaveCount(0);
  });

  test("commit search: composing Enter does not search", async ({ page }) => {
    await open(page, "main");
    const search = view(page).getByRole("textbox", { name: "커밋 검색" });
    await search.fill("저장소");
    await composingEnter(page);
    await page.waitForTimeout(400);
    await expect(row(page, "첫 연결 화면 시안")).not.toHaveClass(/sel/);
  });
});

test.describe("tabs", () => {
  test("Ctrl+T adds a connect tab, Ctrl+Tab / Ctrl+Shift+Tab cycle, Ctrl+W closes", async ({ page }) => {
    await open(page, "main");
    await expect(tabs(page)).toHaveCount(3);
    await page.keyboard.press("Control+t");
    await expect(tabs(page)).toHaveCount(4);
    await expect(page.getByRole("heading", { name: "서버에 연결" })).toBeVisible();
    await expect(tabs(page).nth(3)).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Control+Tab");
    await expect(tabs(page).nth(0)).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Control+Shift+Tab");
    await expect(tabs(page).nth(3)).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Control+w");
    await expect(tabs(page)).toHaveCount(3);
    await expect(tabs(page).nth(2)).toHaveAttribute("aria-selected", "true");
    // Closing the last tab leaves a fresh connect tab.
    await page.keyboard.press("Control+w");
    await page.keyboard.press("Control+w");
    await page.keyboard.press("Control+w");
    await expect(tabs(page)).toHaveCount(1);
    await expect(page.getByRole("heading", { name: "서버에 연결" })).toBeVisible();
  });

  test("tab close button and click switch tabs", async ({ page }) => {
    await open(page, "main");
    await tabs(page).nth(1).click();
    await expect(tabs(page).nth(1)).toHaveAttribute("aria-selected", "true");
    await tabs(page).nth(1).getByRole("button", { name: "탭 닫기" }).click();
    await expect(tabs(page)).toHaveCount(2);
  });
});

test.describe("update card", () => {
  test("on the connect screen: version and notes, 나중에 dismisses", async ({ page }) => {
    await open(page, "connect", { flags: ["update"], waitFor: "connect" });
    const card = page.locator(".update-card");
    await expect(card).toContainText("새 버전 0.2.0이 있습니다", { timeout: 10_000 });
    await expect(card).toContainText("Faster graph paging");
    await card.getByRole("button", { name: "나중에" }).click();
    await expect(card).toHaveCount(0);
  });

  test("업데이트 shows the download progress", async ({ page }) => {
    await open(page, "main", { flags: ["update"] });
    const card = page.locator(".update-card");
    await expect(card).toBeVisible({ timeout: 10_000 });
    await card.getByRole("button", { name: "업데이트" }).click();
    await expect(card).toContainText("업데이트 받는 중");
    await expect(card.locator(".bar")).toBeVisible();
  });

  test("the × button closes it", async ({ page }) => {
    await open(page, "main", { flags: ["update"] });
    const card = page.locator(".update-card");
    await expect(card).toBeVisible({ timeout: 10_000 });
    await card.getByRole("button", { name: "닫기" }).click();
    await expect(card).toHaveCount(0);
  });

  test("settings 정보: 업데이트 확인 offers the card when a version is out", async ({ page }) => {
    await open(page, "about", { flags: ["update"], waitFor: "none" });
    await dialog(page).getByRole("button", { name: "업데이트 확인" }).click();
    await expect(page.locator(".update-card")).toContainText("0.2.0");
  });
});

test.describe("side views", () => {
  test("file history: list, arrows move, Enter jumps to the commit, × and Esc close", async ({ page }) => {
    await open(page, "history");
    const sv = page.getByRole("region", { name: "파일 기록" });
    await expect(sv).toContainText("src/graph/lanes.ts");
    const items = sv.locator(".hist");
    expect(await items.count()).toBeGreaterThan(3);
    await expect(items.first()).toHaveClass(/cur/);
    await items.first().focus();
    await page.keyboard.press("ArrowDown");
    await expect(items.nth(1)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(row(page, "Stash 목록 정렬 순서 수정")).toHaveClass(/sel/);
  });

  test("file history: the × button closes it", async ({ page }) => {
    await open(page, "history");
    const sv = page.getByRole("region", { name: "파일 기록" });
    await sv.getByRole("button", { name: "닫기" }).click();
    await expect(sv).toHaveCount(0);
  });

  test("file history closes with Esc", async ({ page }) => {
    await open(page, "history");
    const sv = page.getByRole("region", { name: "파일 기록" });
    await sv.locator(".hist").first().click();
    await page.keyboard.press("Escape");
    await expect(sv).toHaveCount(0);
  });

  test("blame: every line has its number; the first line names its commit; closes", async ({ page }) => {
    await open(page, "blame");
    const sv = page.getByRole("region", { name: "줄별 작성자" });
    await expect(sv).toContainText("src/graph/lanes.ts");
    const lines = sv.locator(".bl");
    expect(await lines.count()).toBeGreaterThan(5);
    await expect(lines.first().locator(".ln")).toHaveText("1");
    await expect(lines.first().locator(".bl-sha")).toBeVisible();
    await expect(lines.nth(1).locator(".bl-who")).toBeEmpty();
    await sv.getByRole("button", { name: "닫기" }).click();
    await expect(sv).toHaveCount(0);
  });

  test("blame: a commit's SHA jumps to it in the graph", async ({ page }) => {
    await open(page, "blame");
    const sv = page.getByRole("region", { name: "줄별 작성자" });
    await sv.locator(".bl-sha").first().click();
    await expect(view(page).locator(".grow.sel").first()).toBeVisible();
  });

  test("compare: lists changed files, picking one switches the diff, Esc closes", async ({ page }) => {
    await open(page, "compare");
    const sv = page.getByRole("region", { name: "비교" });
    await expect(sv).toContainText("바뀐 파일 5개");
    const files = sv.locator(".f");
    await expect(files).toHaveCount(5);
    const name = sv.locator(".diff-name");
    const first = await name.innerText();
    await files.nth(1).click();
    await expect(name).not.toHaveText(first);
    await expect(files.nth(1)).toHaveClass(/cur/);
    await page.keyboard.press("Escape");
    await expect(sv).toHaveCount(0);
  });
});

test.describe("offline banner", () => {
  test("closed preset: banner with a hint, controls disabled, status dot off", async ({ page }) => {
    await open(page, "closed");
    const banner = page.getByRole("alert").filter({ hasText: "서버 연결이 끊겼습니다" });
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("다시 연결하면 그대로 이어집니다");
    await expect(banner.getByRole("button", { name: "자세히" })).toBeVisible();
    await expect(view(page).getByRole("button", { name: /원격의 새 커밋/ })).toBeDisabled();
    await expect(view(page).locator(".side-host .st")).not.toHaveClass(/ok/);
  });

  test("다시 연결 reconnects: banner goes and the controls come back", async ({ page }) => {
    // (The "closed" preset drops every session it opens, so use a normal one and drop it by hand.)
    await open(page, "commit");
    await mock(page, "drop");
    const banner = page.getByRole("alert").filter({ hasText: "서버 연결이 끊겼습니다" });
    await expect(banner).toBeVisible();
    await banner.getByRole("button", { name: "다시 연결" }).click();
    await expect(banner).toHaveCount(0, { timeout: 15_000 });
    await expect(view(page).getByRole("button", { name: /원격의 새 커밋/ })).toBeEnabled();
    await expect(view(page).locator(".side-host .st")).toHaveClass(/ok/);
  });

  test("a dropped session shows the banner without losing the selected commit", async ({ page }) => {
    await open(page, "commit");
    await expect(view(page).locator(".grow.sel")).toHaveCount(1);
    await mock(page, "drop");
    await expect(page.getByRole("alert").filter({ hasText: "서버 연결이 끊겼습니다" })).toBeVisible();
    await expect(view(page).locator(".grow.sel")).toHaveCount(1);
  });
});
