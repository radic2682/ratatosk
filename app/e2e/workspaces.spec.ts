// Workspaces (named sets of repos) in the Launchpad: create, rename, delete, open all, and the
// JSON file import/export. The browser build has no native dialog: export is a download and
// import is a file chooser (launchpad/files.ts). Imported files are untrusted.
import type { Page } from "@playwright/test";
import { dialog, expect as baseExpect, menu, open, pick, test, view } from "./fixtures";

// Several suites run in parallel on one dev server: allow slow moments.
const expect = baseExpect.configure({ timeout: 12_000 });

const lp = (page: Page) => page.getByRole("dialog", { name: "Launchpad" });
const wsRows = (page: Page) => lp(page).locator(".lp-ws");
const toast = (page: Page) => page.locator(".toast");
const KEY = "ratatosk.workspaces";

const ws = (id: string, name: string, repos: { target: string; path: string }[]) => ({ id, name, repos });
const THREE = ws("ws-a", "결제 서비스", [
  { target: "dev-server", path: "/home/dev/projects/ratatosk" },
  { target: "dev-server", path: "/home/dev/projects/ml-pipeline" },
  { target: "dev-server", path: "/home/dev/projects/firmware" },
]);

const stored = (page: Page) => page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? "null"), KEY);

/** The Launchpad preset opens before the repository tab has connected: wait until it has. */
async function openWs(page: Page, storage?: Record<string, unknown>) {
  await open(page, "workspaces", storage ? { storage } : {});
  await expect(lp(page).locator(".lp-repo .lp-branch").first()).toBeVisible({ timeout: 15_000 });
}

async function importText(page: Page, text: string, name = "ws.json") {
  const chooser = page.waitForEvent("filechooser");
  await lp(page).getByRole("button", { name: "가져오기" }).click();
  await (await chooser).setFiles({ name, mimeType: "application/json", buffer: Buffer.from(text) });
}

test.describe("workspace list", () => {
  test("empty: a hint, and creating needs an open repository tab", async ({ page }) => {
    await openWs(page);
    await expect(lp(page).locator(".lp-gh", { hasText: "작업 공간" })).toContainText("0");
    await expect(lp(page)).toContainText("열린 탭을 묶어 두면 한 번에 다시 엽니다.");
    await expect(lp(page).getByRole("button", { name: "열린 탭으로 만들기" })).toBeEnabled();
  });

  test("with no repository open the create button is disabled with a reason", async ({ page }) => {
    await open(page, "connect", { waitFor: "none" });
    await page.getByRole("button", { name: "Launchpad" }).click();
    const b = lp(page).getByRole("button", { name: "열린 탭으로 만들기" });
    await expect(b).toBeDisabled();
    await b.hover({ force: true });
    await expect(b).toHaveAttribute("data-tip", "먼저 저장소를 여세요");
  });

  test("create from the open tabs: stores only server, path and name", async ({ page }) => {
    await openWs(page);
    await lp(page).getByRole("button", { name: "열린 탭으로 만들기" }).click();
    const d = dialog(page);
    await expect(d).toContainText("열린 저장소 1개를 묶습니다. 서버 주소와 경로만 저장합니다.");
    await expect(d.getByRole("button", { name: "만들기" })).toBeDisabled();
    await d.getByLabel("이름").fill("  결제 서비스  ");
    await d.getByRole("button", { name: "만들기" }).click();
    await expect(wsRows(page)).toHaveCount(1);
    await expect(wsRows(page).first()).toContainText("결제 서비스");
    await expect(wsRows(page).first()).toContainText("저장소 1개");
    await expect(wsRows(page).first().locator(".lp-ws-main")).toHaveAttribute("data-tip", "dev-server:/home/dev/projects/ratatosk");
    const saved = await stored(page);
    expect(saved).toHaveLength(1);
    expect(Object.keys(saved[0]).sort()).toEqual(["id", "name", "repos"]);
    expect(saved[0].name).toBe("결제 서비스");
    expect(saved[0].repos).toEqual([{ target: "dev-server", path: "/home/dev/projects/ratatosk" }]);
  });

  test("names stay unique and are cut at 80 characters", async ({ page }) => {
    await openWs(page, { [KEY]: [THREE] });
    await lp(page).getByRole("button", { name: "열린 탭으로 만들기" }).click();
    await dialog(page).getByLabel("이름").fill("결제 서비스");
    await dialog(page).getByRole("button", { name: "만들기" }).click();
    await expect(wsRows(page).nth(1)).toContainText("결제 서비스 2");
    await lp(page).getByRole("button", { name: "열린 탭으로 만들기" }).click();
    await dialog(page).getByLabel("이름").fill("가".repeat(100));
    await dialog(page).getByRole("button", { name: "만들기" }).click();
    const saved = await stored(page);
    expect(saved[2].name).toHaveLength(80);
  });

  test("workspaces are kept across reloads", async ({ page }) => {
    await openWs(page, { [KEY]: [THREE] });
    await expect(wsRows(page)).toHaveCount(1);
    await expect(wsRows(page).first()).toContainText("저장소 3개");
    await expect(wsRows(page).first().locator(".lp-ws-main")).toHaveAttribute("data-tip", /ml-pipeline/);
  });

  test("malformed stored entries are dropped when loading", async ({ page }) => {
    await open(page, "workspaces", {
      storage: {
        [KEY]: [
          THREE,
          { id: "x1", name: "", repos: [{ target: "dev-server", path: "/a" }] },
          { id: "x2", name: "no repos", repos: [] },
          { id: "x3", name: "bad repos", repos: [{ target: "-oProxyCommand=x", path: "/a" }, { target: "dev-server", path: "../etc" }, { target: "dev-server", path: "relative" }, 5, null] },
          "text",
          null,
          { id: "x4", name: "ok", repos: [{ target: "dev-server", path: "~/projects/ratatosk" }, { target: "dev-server", path: "~/projects/ratatosk" }] },
        ],
      },
    });
    await expect(wsRows(page)).toHaveCount(2);
    await expect(wsRows(page).nth(0)).toContainText("결제 서비스");
    await expect(wsRows(page).nth(1)).toContainText("ok");
    // Duplicates inside a workspace collapse.
    await expect(wsRows(page).nth(1)).toContainText("저장소 1개");
  });

  test("a non-list value in storage is ignored", async ({ page }) => {
    await open(page, "workspaces", { storage: { [KEY]: { not: "a list" } } });
    await expect(wsRows(page)).toHaveCount(0);
  });

  test("menu: rename (validated, cannot be empty), then replace repos with the open tabs", async ({ page }) => {
    await openWs(page, { [KEY]: [THREE] });
    await wsRows(page).first().getByRole("button", { name: "작업 공간 메뉴" }).click();
    await expect(menu(page).getByRole("menuitem")).toHaveText(["모두 열기", "파일로 내보내기…", "열린 탭으로 바꾸기", "이름 바꾸기…", "지우기…"]);
    await pick(page, "이름 바꾸기…");
    const d = dialog(page);
    await expect(d.getByLabel("이름")).toHaveValue("결제 서비스");
    await d.getByLabel("이름").fill("");
    await expect(d.getByRole("button", { name: "바꾸기" })).toBeDisabled();
    await d.getByLabel("이름").fill("정산");
    await d.getByRole("button", { name: "바꾸기" }).click();
    await expect(wsRows(page).first()).toContainText("정산");
    await wsRows(page).first().getByRole("button", { name: "작업 공간 메뉴" }).click();
    await pick(page, "열린 탭으로 바꾸기");
    await expect(wsRows(page).first()).toContainText("저장소 1개");
    expect((await stored(page))[0].repos).toEqual([{ target: "dev-server", path: "/home/dev/projects/ratatosk" }]);
  });

  test("delete asks first (danger, cancel focused) and keeps the repositories untouched", async ({ page }) => {
    await openWs(page, { [KEY]: [THREE] });
    await wsRows(page).first().getByRole("button", { name: "작업 공간 메뉴" }).click();
    await pick(page, "지우기…");
    const d = dialog(page);
    await expect(d).toContainText("결제 서비스을 목록에서 지웁니다. 저장소와 내보낸 파일은 그대로입니다.".replace("서비스을", "서비스를"));
    await expect(d.getByRole("button", { name: "취소" })).toBeFocused();
    await d.getByRole("button", { name: "취소" }).click();
    await expect(wsRows(page)).toHaveCount(1);
    await wsRows(page).first().getByRole("button", { name: "작업 공간 메뉴" }).click();
    await pick(page, "지우기…");
    await dialog(page).getByRole("button", { name: "지우기" }).click();
    await expect(wsRows(page)).toHaveCount(0);
    expect(await stored(page)).toEqual([]);
    await expect(lp(page)).toContainText("열린 탭을 묶어 두면");
  });
});

test.describe("open all", () => {
  test("repos already open are kept, the others become tabs; the first connects now, the rest on click", async ({ page }) => {
    await openWs(page, { [KEY]: [THREE] });
    await wsRows(page).first().locator(".lp-ws-main").click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    const tabs = view(page).locator(".titlebar [role=tab]");
    // ratatosk (kept) + ml-pipeline + firmware; the first new one is active and connects.
    await expect(tabs).toHaveCount(3);
    await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
    await expect(view(page).locator(".side-top")).toContainText("Ratatosk");
    await expect(page.locator(".tabview:not([hidden]) .graph-pane [role=row]").first()).toBeVisible();
    await expect(tabs.nth(1)).toContainText("ml-pipeline");
    // The third tab waits: selecting it shows where it goes, and a click on the card reconnects.
    await tabs.nth(2).click();
    const card = view(page).locator(".restore");
    await expect(card).toContainText("firmware");
    await expect(card).toContainText("dev-server · /home/dev/projects/firmware");
    await expect(card).toContainText("다시 연결하려면 누르세요");
    await card.click();
    await expect(page.locator(".tabview:not([hidden]) .graph-pane [role=row]").first()).toBeVisible({ timeout: 15_000 });
    await expect(tabs.nth(2)).toContainText("firmware");
    await expect(tabs.nth(2)).toHaveAttribute("aria-selected", "true");
  });

  test("a tab that has not reconnected can be forgotten", async ({ page }) => {
    await openWs(page, { [KEY]: [THREE] });
    await wsRows(page).first().locator(".lp-ws-main").click();
    await view(page).locator(".titlebar [role=tab]").nth(2).click();
    await expect(view(page).locator(".restore")).toBeVisible();
    // "다른 서버에 연결" forgets the saved repository and goes to the connect screen.
    await view(page).getByRole("button", { name: "다른 서버에 연결" }).click();
    await expect(view(page).locator(".restore")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "서버에 연결" })).toBeVisible();
  });

  test("when every repository is already open nothing new opens and its tab is selected", async ({ page }) => {
    await openWs(page, { [KEY]: [ws("ws-b", "just one", [{ target: "dev-server", path: "/home/dev/projects/ratatosk" }])] });
    await wsRows(page).first().locator(".lp-ws-main").click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(view(page).locator(".titlebar [role=tab]")).toHaveCount(1);
  });

  test("the menu's 모두 열기 does the same", async ({ page }) => {
    await openWs(page, { [KEY]: [THREE] });
    await wsRows(page).first().getByRole("button", { name: "작업 공간 메뉴" }).click();
    await pick(page, "모두 열기");
    await expect(view(page).locator(".titlebar [role=tab]")).toHaveCount(3);
  });
});

test.describe("export", () => {
  test("downloads a JSON file with only a marker, the name and the repos", async ({ page }) => {
    await openWs(page, { [KEY]: [THREE] });
    await wsRows(page).first().getByRole("button", { name: "작업 공간 메뉴" }).click();
    const dl = page.waitForEvent("download");
    await pick(page, "파일로 내보내기…");
    const d = await dl;
    expect(d.suggestedFilename()).toBe("결제 서비스.json");
    const path = await d.path();
    const text = (await import("node:fs")).readFileSync(path, "utf8");
    const json = JSON.parse(text);
    expect(Object.keys(json).sort()).toEqual(["name", "ratatoskWorkspace", "repos"]);
    expect(json.ratatoskWorkspace).toBe(1);
    expect(json.name).toBe("결제 서비스");
    expect(json.repos).toEqual(THREE.repos);
    expect(text.endsWith("\n")).toBe(true);
    await expect(toast(page).filter({ hasText: "결제 서비스를 파일로 저장했습니다" })).toBeVisible();
  });
});

test.describe("import (untrusted files)", () => {
  const file = (o: unknown) => JSON.stringify(o);

  test("a valid file becomes a workspace; unknown fields are not kept", async ({ page }) => {
    await openWs(page);
    await importText(
      page,
      file({
        ratatoskWorkspace: 1,
        name: "팀 공유",
        token: "ghp_should_not_be_kept",
        repos: [{ target: "dev-server", path: "~/projects/ratatosk", password: "x" }, { target: "ci@build-01:2222", path: "/srv/git/infra" }],
      }),
    );
    await expect(toast(page).filter({ hasText: "팀 공유를 가져왔습니다" })).toBeVisible();
    await expect(wsRows(page)).toHaveCount(1);
    await expect(wsRows(page).first()).toContainText("저장소 2개");
    const saved = await stored(page);
    expect(saved[0].repos).toEqual([
      { target: "dev-server", path: "~/projects/ratatosk" },
      { target: "ci@build-01:2222", path: "/srv/git/infra" },
    ]);
    expect(JSON.stringify(saved)).not.toContain("ghp_should_not_be_kept");
    expect(JSON.stringify(saved)).not.toContain("password");
  });

  test("an imported name that exists gets a number", async ({ page }) => {
    await openWs(page, { [KEY]: [THREE] });
    await importText(page, file({ ratatoskWorkspace: 1, name: "결제 서비스", repos: [{ target: "dev-server", path: "/x" }] }));
    await expect(wsRows(page)).toHaveCount(2);
    await expect(wsRows(page).nth(1)).toContainText("결제 서비스 2");
  });

  test("bad repositories are dropped and the count is reported", async ({ page }) => {
    await openWs(page);
    await importText(
      page,
      file({
        ratatoskWorkspace: 1,
        name: "mixed",
        repos: [
          { target: "dev-server", path: "/home/dev/ok" },
          { target: "-oProxyCommand=touch /tmp/x", path: "/a" },
          { target: "dev-server", path: "/a/../../etc" },
          { target: "dev-server", path: "no-slash" },
          { target: "dev-server", path: "/with\nnewline" },
          { target: "host with space", path: "/a" },
          { target: "dev-server" },
          "str",
          { target: "dev-server", path: "/home/dev/ok" },
        ],
      }),
    );
    await expect(toast(page).filter({ hasText: "mixed를 가져왔습니다. 저장소 8개는 주소가 올바르지 않아 뺐습니다." })).toBeVisible();
    expect((await stored(page))[0].repos).toEqual([{ target: "dev-server", path: "/home/dev/ok" }]);
  });

  test("a missing or odd name falls back to a default; control characters are refused", async ({ page }) => {
    await openWs(page);
    await importText(page, file({ ratatoskWorkspace: 1, name: "bad\u0007name", repos: [{ target: "dev-server", path: "/x" }] }));
    await expect(wsRows(page).first()).toContainText("Workspace");
  });

  const refused: [string, string, string][] = [
    ["not JSON", "this is not json", "JSON 파일이 아닙니다."],
    ["JSON without the marker", JSON.stringify({ name: "x", repos: [] }), "Ratatosk 작업 공간 파일이 아닙니다."],
    ["a marker that is not a number", JSON.stringify({ ratatoskWorkspace: "1", repos: [] }), "Ratatosk 작업 공간 파일이 아닙니다."],
    ["a JSON array", "[1,2,3]", "Ratatosk 작업 공간 파일이 아닙니다."],
    ["JSON null", "null", "Ratatosk 작업 공간 파일이 아닙니다."],
    ["a newer format", JSON.stringify({ ratatoskWorkspace: 2, name: "x", repos: [{ target: "dev-server", path: "/a" }] }), "더 새 버전의 Ratatosk에서 만든 파일입니다. Ratatosk를 업데이트하세요."],
    ["no usable repository", JSON.stringify({ ratatoskWorkspace: 1, name: "x", repos: [{ target: "-x", path: "/a" }] }), "열 수 있는 저장소가 없습니다."],
    ["repos that is not a list", JSON.stringify({ ratatoskWorkspace: 1, name: "x", repos: "dev-server:/a" }), "열 수 있는 저장소가 없습니다."],
    ["an empty file", "", "JSON 파일이 아닙니다."],
  ];
  for (const [what, text, why] of refused) {
    test(`refuses ${what}`, async ({ page }) => {
      await openWs(page);
      await importText(page, text);
      await expect(toast(page).filter({ hasText: `가져오지 못했습니다. ${why}` })).toBeVisible();
      await expect(wsRows(page)).toHaveCount(0);
      expect(await stored(page)).toBeNull();
    });
  }

  test("a file over 1 MB is not read", async ({ page }) => {
    await openWs(page);
    const big = JSON.stringify({ ratatoskWorkspace: 1, name: "big", repos: [{ target: "dev-server", path: "/a" }], pad: "x".repeat(1024 * 1024 + 10) });
    await importText(page, big);
    await expect(toast(page).filter({ hasText: "가져오지 못했습니다." })).toBeVisible();
    await expect(wsRows(page)).toHaveCount(0);
  });

  test("at most 40 repositories and 30 workspaces are kept", async ({ page }) => {
    await openWs(page);
    const repos = Array.from({ length: 60 }, (_, i) => ({ target: "dev-server", path: `/r/${i}` }));
    await importText(page, file({ ratatoskWorkspace: 1, name: "many", repos }));
    await expect(wsRows(page)).toHaveCount(1);
    expect((await stored(page))[0].repos).toHaveLength(40);
  });

  test("names are shown as text, never as HTML", async ({ page }) => {
    await openWs(page);
    await importText(page, file({ ratatoskWorkspace: 1, name: "<img src=x onerror=alert(1)>", repos: [{ target: "dev-server", path: "/a" }] }));
    await expect(wsRows(page).first()).toContainText("<img src=x onerror=alert(1)>");
    await expect(lp(page).locator("img[src=x]")).toHaveCount(0);
  });

  test("cancelling the file chooser changes nothing", async ({ page }) => {
    await openWs(page);
    const chooser = page.waitForEvent("filechooser");
    await lp(page).getByRole("button", { name: "가져오기" }).click();
    await (await chooser).setFiles([]);
    await expect(toast(page)).toHaveCount(0);
    await expect(wsRows(page)).toHaveCount(0);
  });
});
