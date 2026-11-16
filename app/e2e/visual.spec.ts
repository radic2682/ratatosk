// Screenshot baselines for the key screens, light and dark (fictional mock data only; no &photos).
// Baselines differ per OS (font rendering), so they live under __screenshots__/<platform>/ and the
// suite skips a screen when its platform has no baseline yet. Create or refresh them with
//   npm run e2e:update-shots
// using Playwright's bundled chromium (not msedge/chrome: RATATOSK_E2E_CHANNEL unset).
import { existsSync } from "node:fs";
import type { Page } from "@playwright/test";
import { dialog, expect, menu, open, test, view } from "./fixtures";

// Smaller than the default window keeps the baselines light (under ~150 KB each).
test.use({ viewport: { width: 1200, height: 720 } });

interface Shot {
  name: string;
  preset: string | null;
  opts?: { waitFor?: "repo" | "connect" | "picker" | "none"; flags?: string[] };
  setup?: (page: Page) => Promise<void>;
  /** Top part of the window only (busy screens would make the picture heavy). */
  clipHeight?: number;
}

const shots: Shot[] = [
  { name: "connect", preset: null },
  { name: "picker", preset: "picker" },
  { name: "repo", preset: "main", clipHeight: 420 },
  {
    name: "diff-pane",
    preset: "main",
    setup: async (page) => {
      await view(page).getByRole("listbox", { name: "스테이징 안 됨" }).getByRole("option").first().click();
      await expect(view(page).locator(".diff-pane .hunk").first()).toBeVisible();
    },
  },
  {
    name: "diff-pane-commit",
    preset: "commit",
    setup: async (page) => {
      await view(page).getByRole("listbox", { name: "바뀐 파일" }).getByRole("option").first().click();
      await expect(view(page).locator(".diff-pane .hunk").first()).toBeVisible();
    },
  },
  { name: "commit-info", preset: "commit", clipHeight: 420, setup: (page) => expect(view(page).getByRole("tab", { name: "커밋 정보" })).toHaveAttribute("aria-selected", "true") },
  { name: "context-menu", preset: "ctxmenu", setup: (page) => expect(menu(page)).toBeVisible() },
  { name: "settings", preset: "settings", opts: { waitFor: "none" }, setup: (page) => expect(dialog(page)).toContainText("언어") },
  { name: "palette", preset: "palette", setup: (page) => expect(page.getByRole("dialog", { name: "명령" })).toBeVisible() },
  { name: "merge-conflict", preset: "merge", setup: (page) => expect(view(page).locator(".op-bar")).toBeVisible() },
  { name: "rebase-dialog", preset: "rebase", setup: (page) => expect(dialog(page)).toBeVisible() },
  { name: "launchpad", preset: "launchpad", opts: { waitFor: "none" }, setup: (page) => expect(page.locator(".lp-seg")).toBeVisible() },
  { name: "pr-detail", preset: "forge-detail", setup: (page) => expect(page.getByRole("region", { name: /^PR #/ })).toBeVisible() },
];

for (const theme of ["light", "dark"] as const) {
  test.describe(`visual (${theme})`, () => {
    for (const s of shots) {
      test(s.name, async ({ page }, testInfo) => {
        const file = `${s.name}-${theme}.png`;
        const updating = testInfo.config.updateSnapshots === "all" || testInfo.config.updateSnapshots === "changed";
        test.skip(!updating && !existsSync(testInfo.snapshotPath(file)), `no baseline for ${process.platform}: run "npm run e2e:update-shots" on this OS first`);
        await open(page, s.preset, { ...s.opts, flags: [...(s.opts?.flags ?? []), theme] });
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await s.setup?.(page);
        // Webfonts, entrance animations and lazy chunks settle before the picture.
        await page.evaluate(() => document.fonts.ready);
        await page.waitForTimeout(600);
        await page.mouse.move(0, 0);
        await expect(page).toHaveScreenshot(file, { animations: "disabled", caret: "hide", clip: s.clipHeight ? { x: 0, y: 0, width: 1200, height: s.clipHeight } : undefined });
      });
    }
  });
}
