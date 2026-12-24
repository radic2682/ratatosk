// Saving commits as patches and applying them (mock bridge: the browser's download and file picker).
import { readFile } from "node:fs/promises";
import { dialog, expect, menu, open, row, test, view } from "./fixtures";
import { ctx, localRow, openPlain } from "./gitops";
import type { Page } from "@playwright/test";

const diff = (body: string) => `diff --git a/src/graph/lanes.ts b/src/graph/lanes.ts\n--- a/src/graph/lanes.ts\n+++ b/src/graph/lanes.ts\n@@ -1 +1 @@\n-const A = 1;\n+${body}\n`;
const mail = (subject: string, body = "const A = 2;") => `From ${"a".repeat(40)} Mon Sep 17 00:00:00 2001\nFrom: Kim <kim@example.invalid>\nSubject: [PATCH] ${subject}\n\n---\n${diff(body)}`;

async function palette(page: Page) {
  await page.keyboard.press("Control+p");
  await page.getByRole("textbox", { name: "명령 찾기" }).fill("패치 적용");
  await page.keyboard.press("Enter");
  await expect(dialog(page)).toContainText("패치 적용");
}
const area = (page: Page) => dialog(page).getByRole("textbox", { name: "패치 내용" });
const apply = (page: Page) => dialog(page).getByRole("button", { name: "적용", exact: true });
const radio = (page: Page, name: RegExp) => dialog(page).getByRole("radio", { name });
const topMsg = (page: Page) => view(page).locator(".graph-pane [role=row] .c-msg").nth(1);

test("a commit is saved as a .patch file", async ({ page }) => {
  await openPlain(page);
  const target = view(page).locator(".graph-pane [role=row]:not(:has(.merge-ic))").nth(2);
  const summary = await target.locator(".c-msg").innerText();
  await target.click({ button: "right" });
  const download = page.waitForEvent("download");
  await menu(page).getByRole("menuitem", { name: "패치로 저장…" }).click();
  const d = await download;
  expect(d.suggestedFilename()).toMatch(/^0001-.*\.patch$/);
  const text = await readFile(await d.path(), "utf8");
  expect(text).toMatch(/^From [0-9a-f]{40} /);
  expect(text).toContain(summary.split(" ")[0]);
});

test("a branch's commits are saved together", async ({ page }) => {
  await openPlain(page);
  const download = page.waitForEvent("download");
  await ctx(page, localRow(page, "feature/search-21"), /커밋을 패치로 저장/);
  const d = await download;
  expect(await readFile(await d.path(), "utf8")).toContain("Subject: [PATCH");
});

test("pasted mail applies as a commit", async ({ page }) => {
  await openPlain(page);
  await palette(page);
  await expect(apply(page)).toBeDisabled();
  await area(page).fill(mail("Raise the lane limit"));
  await expect(radio(page, /git am/)).toBeChecked();
  await expect(dialog(page)).toContainText("커밋 1개, 파일 1개");
  // The mock refuses `am` over staged changes, as git does: the reason stays in the dialog.
  await apply(page).click();
  await expect(dialog(page)).toContainText("스테이징된 변경이 있습니다");
});

test("on a clean tree the commit lands", async ({ page }) => {
  await open(page, "main", { flags: ["clean"] });
  await palette(page);
  await area(page).fill(mail("Raise the lane limit"));
  await apply(page).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(view(page).locator(".graph-pane [role=row] .c-msg").first()).toHaveText("Raise the lane limit");
});

test("a bare diff can only change files", async ({ page }) => {
  await openPlain(page);
  await palette(page);
  await area(page).fill(diff("const A = 3;"));
  await expect(radio(page, /git am/)).toBeDisabled();
  await expect(radio(page, /git apply/)).toBeChecked();
  await apply(page).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("a patch that does not fit keeps the dialog and says so", async ({ page }) => {
  await openPlain(page);
  await palette(page);
  await area(page).fill(diff("stale"));
  await apply(page).click();
  await expect(dialog(page)).toContainText("패치가 지금 파일과 맞지 않아");
});

test("a picked file is shown by name and can be removed", async ({ page }) => {
  await openPlain(page);
  await palette(page);
  const chooser = page.waitForEvent("filechooser");
  await dialog(page).getByRole("button", { name: "파일 고르기" }).click();
  await (await chooser).setFiles({ name: "0001-lanes.patch", mimeType: "text/x-patch", buffer: Buffer.from(mail("From a file")) });
  await expect(dialog(page)).toContainText("0001-lanes.patch");
  await expect(area(page)).toHaveValue(/From a file/);
  await dialog(page).getByRole("button", { name: "파일 빼기" }).click();
  await expect(area(page)).toHaveValue("");
});

test("a conflict in git am shows the operation banner, and abort clears it", async ({ page }) => {
  await open(page, "main", { flags: ["clean"] });
  await palette(page);
  await area(page).fill(mail("conflict case"));
  await apply(page).click();
  await expect(dialog(page)).toContainText("패치를 적용하다 멈췄습니다");
  await page.keyboard.press("Escape");
  const banner = view(page).locator(".op-bar");
  await expect(banner).toContainText("패치 적용");
  await banner.getByRole("button", { name: "중단" }).click();
  await dialog(page).getByRole("button", { name: "중단" }).click();
  await expect(banner).toHaveCount(0);
});

test("an older server program has patches turned off", async ({ page }) => {
  await open(page, "main", { flags: ["oldserver"] });
  await row(page, /./).waitFor();
  await view(page).locator(".graph-pane [role=row]:not(:has(.merge-ic))").nth(2).click({ button: "right" });
  await expect(menu(page).getByRole("menuitem", { name: "패치로 저장…" })).toBeDisabled();
});
