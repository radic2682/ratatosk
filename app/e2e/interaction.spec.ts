// Interaction details on every screen state, light and dark: pointer cursor on clickables, no pointer
// on disabled controls and bars, labels on icon buttons, centred one-line control text.
// The probe lives in ./interaction.ts (the same rules as scripts/dev/check-interaction.mjs).
import type { Page } from "@playwright/test";
import { dialog, expect, menu, open, row, rows, test, view, waitRepo } from "./fixtures";
import { interactionProblems } from "./interaction";

interface Screen {
  name: string;
  /** Preset to open (null: the plain connect screen). */
  preset: string | null;
  opts?: { noTour?: boolean; waitFor?: "repo" | "connect" | "picker" | "none"; flags?: string[]; storage?: Record<string, unknown> };
  /** Gets from the preset to the state under test; must end with that state on screen. */
  setup?: (page: Page) => Promise<void>;
}

const settled = (page: Page) => page.waitForTimeout(350);

const screens: Screen[] = [
  { name: "connect", preset: null },
  {
    name: "connect with error",
    preset: "error-connect",
    opts: { waitFor: "none" },
    setup: (page) => expect(page.getByRole("alert")).toContainText("연결하지 못했습니다"),
  },
  {
    name: "connect with restore offer",
    preset: "restore",
    opts: { waitFor: "connect" },
    setup: (page) => expect(page.getByRole("region", { name: "지난 탭" })).toBeVisible(),
  },
  { name: "prompt dialog (OTP)", preset: "prompt", opts: { waitFor: "none" }, setup: (page) => expect(dialog(page)).toContainText("인증 코드") },
  { name: "prompt dialog (password)", preset: "password", opts: { waitFor: "none" }, setup: (page) => expect(dialog(page)).toContainText("비밀번호") },
  { name: "host key prompt", preset: "hostkey", opts: { waitFor: "none" }, setup: (page) => expect(dialog(page)).toContainText("처음 보는 서버") },
  { name: "picker", preset: "picker" },
  { name: "repo view", preset: "main" },
  {
    name: "diff open",
    preset: "main",
    setup: async (page) => {
      await view(page).locator(".f").nth(1).click();
      await expect(view(page).locator(".diff-pane .diff-body")).toBeVisible();
    },
  },
  { name: "commit info", preset: "commit", setup: (page) => expect(view(page).getByRole("tab", { name: "커밋 정보" })).toHaveAttribute("aria-selected", "true") },
  { name: "context menu", preset: "ctxmenu", setup: (page) => expect(menu(page)).toBeVisible() },
  {
    name: "gear menu",
    preset: "main",
    setup: async (page) => {
      await page.getByRole("button", { name: "설정과 정보" }).first().click();
      await expect(menu(page)).toBeVisible();
    },
  },
  { name: "settings: select menu open", preset: "settings", opts: { waitFor: "none" }, setup: async (page) => {
      await dialog(page).getByRole("button", { name: /^테마: / }).click();
      await expect(menu(page)).toBeVisible();
    } },
  ...["일반", "그래프", "커밋", "계정", "AI"].map<Screen>((s) => ({
    name: `settings: ${s}`,
    preset: "settings",
    opts: { waitFor: "none" },
    setup: async (page) => {
      await dialog(page).getByRole("tab", { name: s }).click();
      await expect(dialog(page).getByRole("heading", { name: s })).toBeVisible();
    },
  })),
  { name: "about", preset: "about", opts: { waitFor: "none" }, setup: (page) => expect(dialog(page)).toContainText("버전") },
  { name: "palette", preset: "palette", setup: (page) => expect(page.getByRole("dialog", { name: "명령" })).toBeVisible() },
  {
    name: "shortcuts",
    preset: "main",
    setup: async (page) => {
      await page.keyboard.press("Control+/");
      await expect(dialog(page)).toContainText("Ctrl");
    },
  },
  { name: "branch dialog", preset: "branch", setup: (page) => expect(dialog(page)).toBeVisible() },
  { name: "discard confirm", preset: "discard", setup: (page) => expect(dialog(page)).toBeVisible() },
  {
    name: "diff pane (commit file)",
    preset: "commit",
    setup: async (page) => {
      await view(page).getByRole("listbox", { name: "바뀐 파일" }).getByRole("option").first().click();
      await expect(view(page).locator(".diff-pane .diff-body")).toBeVisible();
    },
  },
  { name: "file history", preset: "history", setup: (page) => expect(page.getByRole("region", { name: "파일 기록" })).toBeVisible() },
  { name: "blame", preset: "blame", setup: (page) => expect(page.getByRole("region", { name: "줄별 작성자" })).toBeVisible() },
  { name: "compare", preset: "compare", setup: (page) => expect(page.getByRole("region", { name: "비교" })).toBeVisible() },
  { name: "merge banner", preset: "merge", setup: (page) => expect(view(page).locator(".op-bar")).toBeVisible() },
  { name: "merge editor", preset: "mergeeditor", setup: (page) => expect(page.getByRole("dialog", { name: "병합 편집기" })).toBeVisible() },
  { name: "rebase dialog", preset: "rebase", setup: (page) => expect(dialog(page)).toBeVisible() },
  { name: "terminal panel", preset: "terminal", setup: (page) => expect(page.locator(".term-panel")).toBeVisible() },
  { name: "launchpad", preset: "launchpad", opts: { waitFor: "none" }, setup: async (page) => {
      // The lists fill in after the forge call returns (counts appear when loading ends).
      await expect(page.locator(".lp-seg")).toBeVisible();
      await expect(page.locator(".lp-seg-n").first()).toBeVisible();
      await expect(page.locator(".lp-repo").first()).toBeVisible();
    } },
  { name: "forge PR detail", preset: "forge-detail", setup: (page) => expect(page.getByRole("region", { name: /^PR #/ })).toBeVisible() },
  { name: "forge section", preset: "forge" },
  {
    name: "AI consent",
    preset: "ai-ask",
    setup: async (page) => {
      await view(page).locator(".f").first().click();
      await view(page).getByRole("button", { name: /^메시지 만들기/ }).click();
      await expect(dialog(page)).toContainText("AI에 보낼 내용");
    },
  },
  { name: "tour card (repo)", preset: "tour", opts: { noTour: false }, setup: (page) => expect(page.locator(".tour-card")).toBeVisible({ timeout: 10_000 }) },
  { name: "tour card (connect)", preset: "tour-connect", opts: { noTour: false, waitFor: "connect" }, setup: (page) => expect(page.locator(".tour-card")).toBeVisible({ timeout: 10_000 }) },
  { name: "offline banner", preset: "closed", setup: (page) => expect(page.getByRole("alert")).toBeVisible() },
  { name: "update card", preset: "main", opts: { flags: ["update"] }, setup: (page) => expect(page.locator(".update-card")).toBeVisible({ timeout: 10_000 }) },
  { name: "empty repo", preset: "empty" },
  { name: "detached HEAD", preset: "detached" },
  { name: "stash view", preset: "stashview" },
  {
    name: "search results",
    preset: "search",
    // Rows past the loaded window are skeleton buttons; they must still carry a label.
    setup: async (page) => {
      await expect(page.locator(".hit-msg").first()).toBeVisible();
    },
  },
];

for (const theme of ["light", "dark"] as const) {
  test.describe(`interaction details (${theme})`, () => {
    for (const s of screens) {
      test(s.name, async ({ page }) => {
        const flags = [...(s.opts?.flags ?? []), theme];
        await open(page, s.preset, { ...s.opts, flags });
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await s.setup?.(page);
        await settled(page);
        expect(await interactionProblems(page)).toEqual([]);
      });
    }
  });
}

// Keep the imports used by future screens honest.
void [row, rows, waitRepo];
