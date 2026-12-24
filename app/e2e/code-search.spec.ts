import { expect, test, type Page } from "@playwright/test";
import { open, view, rows } from "./fixtures";

const field = (page: Page) => view(page).getByRole("textbox", { name: "커밋 검색" });
const menu = (page: Page) => page.locator(".search-menu");
const hits = (page: Page) => menu(page).locator(".hit");
const scope = (page: Page, name: string) => menu(page).getByRole("radio", { name, exact: true });

async function codeScope(page: Page) {
  await page.keyboard.press("Control+k");
  await scope(page, "코드").click();
  await expect(scope(page, "코드")).toHaveAttribute("aria-checked", "true");
  await expect(field(page)).toBeFocused();
}

test.describe("code search", () => {
  test("Enter searches, Enter again jumps to the hit; the scope is remembered", async ({ page }) => {
    await open(page, "main");
    await codeScope(page);
    await field(page).fill("parse_hunk");
    await expect(menu(page)).toContainText("Enter를 누르면");
    await expect(hits(page)).toHaveCount(0);
    await field(page).press("Enter");
    await expect(menu(page).getByRole("status")).toContainText("찾는 중");
    await expect(hits(page).first()).toBeVisible();
    const sha = await hits(page).first().locator(".mono").innerText();
    await field(page).press("Enter");
    await expect(menu(page)).toHaveCount(0);
    await expect(view(page).locator(".graph-pane [role=row].sel")).toBeVisible();
    await expect(view(page).locator(".ci dd code").first()).toContainText(sha);
    await page.keyboard.press("Control+k");
    await expect(scope(page, "코드")).toHaveAttribute("aria-checked", "true");
    await scope(page, "메시지 · 작성자 · SHA").click();
    await field(page).fill("inotify");
    await expect(hits(page).first()).toContainText("inotify");
    await expect(rows(page).first()).toBeVisible();
  });

  test("a running search can be cancelled, and changing the text drops the results", async ({ page }) => {
    await open(page, "main", { flags: ["codeslow"] });
    await codeScope(page);
    await field(page).fill("x");
    await menu(page).getByRole("button", { name: "찾기" }).click();
    await expect(menu(page).getByRole("status")).toContainText("찾는 중");
    await menu(page).getByRole("button", { name: "취소" }).click();
    await expect(menu(page).getByRole("status")).toHaveCount(0);
    await expect(menu(page).getByRole("button", { name: "찾기" })).toBeVisible();
    await field(page).press("Enter");
    await expect(menu(page).getByRole("status")).toContainText("찾는 중");
    await field(page).press("Escape");
    await expect(menu(page)).toHaveCount(0);
    await field(page).focus();
    await expect(menu(page).getByRole("status")).toHaveCount(0);
  });

  test("a cut list says so, and a bad regular expression is reported", async ({ page }) => {
    await open(page, "main", { flags: ["codemore"] });
    await codeScope(page);
    await field(page).fill("x");
    await field(page).press("Enter");
    await expect(menu(page)).toContainText("더 있음 (처음 8개)");
    await menu(page).getByText("정규식", { exact: true }).click();
    await expect(hits(page)).toHaveCount(0);
    await field(page).fill("(");
    await field(page).press("Enter");
    await expect(menu(page).getByRole("alert")).toHaveText("정규식이 올바르지 않습니다");
  });

  test("no hits, and a server too old for the request", async ({ page }) => {
    await open(page, "main");
    await codeScope(page);
    await field(page).fill("없는 글자");
    await field(page).press("Enter");
    await expect(menu(page)).toContainText("맞는 커밋이 없습니다");
    await open(page, "main", { flags: ["oldserver"] });
    await codeScope(page);
    await field(page).fill("x");
    await field(page).press("Enter");
    await expect(menu(page).getByRole("alert")).toContainText("서버의 Ratatosk가 오래되어");
  });

  test("모든 브랜치 reaches hidden branches, and a hit with no row shows its detail", async ({ page }) => {
    await open(page, "main");
    await view(page).locator(".side [role=treeitem]").filter({ hasText: "graph-canvas" }).first().click({ button: "right" });
    await page.getByRole("menuitem", { name: "이 브랜치만 보기", exact: true }).click();
    await codeScope(page);
    await field(page).fill("x");
    await field(page).press("Enter");
    await expect(hits(page).first()).toBeVisible();
    const narrow = await hits(page).first().locator(".mono").innerText();
    await menu(page).getByText("모든 브랜치", { exact: true }).click();
    await expect(hits(page)).toHaveCount(0);
    await field(page).press("Enter");
    await expect(hits(page).first()).toBeVisible();
    await expect(hits(page).first().locator(".mono")).not.toHaveText(narrow);
    await expect(menu(page)).not.toContainText("오래되어");
    const sha = await hits(page).first().locator(".mono").innerText();
    const subject = await hits(page).first().locator(".hit-msg").innerText();
    await hits(page).first().click();
    await expect(view(page).locator(".ci-title")).toHaveText(subject);
    await expect(view(page).locator(".ci dd code").first()).toContainText(sha);
    await expect(view(page).locator(".graph-pane [role=row][aria-selected=true]")).toHaveCount(0);
  });

  test("a server that ignores 모든 브랜치 is called out", async ({ page }) => {
    await open(page, "main", { flags: ["oldrefs"] });
    await codeScope(page);
    await menu(page).getByText("모든 브랜치", { exact: true }).click();
    await field(page).fill("x");
    await field(page).press("Enter");
    await expect(hits(page).first()).toBeVisible();
    await expect(menu(page)).toContainText("그래프에 보이는 브랜치만 찾았습니다");
  });

  test("the palette opens search in the code scope", async ({ page }) => {
    await open(page, "main");
    await page.keyboard.press("Control+p");
    await page.getByRole("textbox", { name: "명령 찾기" }).fill("코드로 커밋 찾기");
    await page.keyboard.press("Enter");
    await expect(scope(page, "코드")).toHaveAttribute("aria-checked", "true");
    await expect(field(page)).toBeFocused();
  });
});
