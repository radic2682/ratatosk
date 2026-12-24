// The built-in terminal against the mock's pretend shell. xterm draws with WebGL, so the screen
// is read from the terminal buffer that the app exposes to tests (window.__ratatoskTerms).
import type { Page } from "@playwright/test";
import { expect as baseExpect, open, test, view } from "./fixtures";

// Several suites run in parallel on one dev server: allow slow moments.
const expect = baseExpect.configure({ timeout: 12_000 });

const panel = (page: Page) => view(page).locator(".term-panel");
const termBtn = (page: Page) => view(page).getByRole("button", { name: /^터미널( 숨기기)?$/ }).first();

/** All text on the first (or n-th) terminal's screen and scrollback, trailing blanks trimmed. */
async function screen(page: Page, n = 0): Promise<string> {
  return page.evaluate((i) => {
    const t = (window as unknown as { __ratatoskTerms?: { buffer: { active: { length: number; getLine(y: number): { translateToString(trim: boolean): string } | undefined } } }[] }).__ratatoskTerms?.[i];
    if (!t) return "";
    const b = t.buffer.active;
    const out: string[] = [];
    for (let y = 0; y < b.length; y++) out.push(b.getLine(y)?.translateToString(true) ?? "");
    return out.join("\n").trimEnd();
  }, n);
}
const shows = (page: Page, text: string | RegExp, n = 0) => expect.poll(() => screen(page, n)).toMatch(typeof text === "string" ? new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) : text);
const focusTerm = async (page: Page) => {
  await panel(page).locator(".term-view:not([hidden]) .xterm-helper-textarea").focus();
};

test.describe("terminal", () => {
  test("opens docked, shows the welcome and a prompt in the repo folder", async ({ page }) => {
    await open(page, "terminal");
    await expect(panel(page)).toBeVisible();
    await expect(panel(page).getByRole("tab")).toHaveText("dev-server");
    await shows(page, "Welcome to Ubuntu 24.04 LTS");
    await shows(page, /dev@dev-server:~\/projects\/ratatosk\$/);
    await expect(termBtn(page)).toHaveAttribute("aria-pressed", "true");
  });

  test("toolbar button toggles the panel; the shell keeps running while hidden", async ({ page }) => {
    await open(page, "main");
    await expect(page.locator(".term-panel")).toHaveCount(0);
    await view(page).getByRole("button", { name: "터미널", exact: true }).click();
    await expect(panel(page)).toBeVisible();
    await shows(page, /\$$/);
    await focusTerm(page);
    await page.keyboard.type("pwd");
    await view(page).getByRole("button", { name: "터미널 숨기기" }).first().click();
    await expect(panel(page)).toBeHidden();
    await view(page).getByRole("button", { name: "터미널", exact: true }).click();
    await expect(panel(page)).toBeVisible();
    // Same shell: what was typed is still on the line.
    await shows(page, /\$ pwd$/);
  });

  test("Ctrl+` toggles from anywhere", async ({ page }) => {
    await open(page, "main");
    await page.keyboard.press("Control+`");
    await expect(panel(page)).toBeVisible();
    await page.keyboard.press("Control+`");
    await expect(panel(page)).toBeHidden();
  });

  test("pwd, ls, git status and an unknown command", async ({ page }) => {
    await open(page, "terminal");
    await shows(page, /\$$/);
    await focusTerm(page);
    await page.keyboard.type("pwd");
    await page.keyboard.press("Enter");
    await shows(page, /\n\/home\/dev\/projects\/ratatosk\n/);
    await page.keyboard.type("ls");
    await page.keyboard.press("Enter");
    await shows(page, /docs\s+src\s+tests\s+Cargo\.toml/);
    await page.keyboard.type("git status");
    await page.keyboard.press("Enter");
    await shows(page, "On branch feature/graph-canvas");
    await shows(page, "modified:   src/graph/lanes.ts");
    await page.keyboard.type("frobnicate --now");
    await page.keyboard.press("Enter");
    await shows(page, "frobnicate: this is the example repository's pretend shell");
  });

  test("Backspace edits the line and Ctrl+C abandons it", async ({ page }) => {
    await open(page, "terminal");
    await shows(page, /\$$/);
    await focusTerm(page);
    await page.keyboard.type("pwdx");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Enter");
    await shows(page, /\n\/home\/dev\/projects\/ratatosk\n/);
    await page.keyboard.type("uname -a");
    await page.keyboard.press("Control+c");
    await shows(page, /uname -a\^C/);
    // The abandoned line was not run.
    expect(await screen(page)).not.toContain("GNU/Linux");
  });

  test("clear wipes the screen", async ({ page }) => {
    await open(page, "terminal");
    await shows(page, /\$$/);
    await focusTerm(page);
    await page.keyboard.type("uname -a");
    await page.keyboard.press("Enter");
    await shows(page, "GNU/Linux");
    await page.keyboard.type("clear");
    await page.keyboard.press("Enter");
    // The visible rows no longer hold the old output.
    await expect
      .poll(() =>
        page.evaluate(() => {
          const t = (window as unknown as { __ratatoskTerms: { rows: number; buffer: { active: { baseY: number; getLine(y: number): { translateToString(b: boolean): string } } } }[] }).__ratatoskTerms[0];
          const b = t.buffer.active;
          const rows: string[] = [];
          for (let y = 0; y < t.rows; y++) rows.push(b.getLine(b.baseY + y).translateToString(true));
          return rows.join("\n");
        }),
      )
      .not.toContain("GNU/Linux");
  });

  test("Ctrl+W inside the terminal goes to the shell and does not close the app tab", async ({ page }) => {
    await open(page, "terminal");
    await shows(page, /\$$/);
    await view(page).getByRole("button", { name: "새 탭" }).or(page.getByRole("button", { name: "새 탭" })).first().click();
    const tabs = page.locator(".titlebar [role=tab]:visible");
    await expect(tabs).toHaveCount(2);
    await page.getByRole("tab").first().click();
    await focusTerm(page);
    await page.keyboard.press("Control+w");
    await expect(tabs).toHaveCount(2);
    await expect(panel(page)).toBeVisible();
    // Outside the terminal the same chord closes the tab.
    await view(page).locator(".graph-pane").click({ position: { x: 5, y: 5 } });
    await page.keyboard.press("Control+w");
    await expect(tabs).toHaveCount(1);
  });

  test("exit ends the shell: the tab is marked and a note says so", async ({ page }) => {
    await open(page, "terminal");
    await shows(page, /\$$/);
    await focusTerm(page);
    await page.keyboard.type("exit");
    await page.keyboard.press("Enter");
    await shows(page, "터미널이 끝났습니다. (0)");
    await expect(panel(page).locator(".term-tab")).toHaveClass(/exited/);
  });

  test("several terminals: numbered tabs, switching keeps each screen, closing the last hides the panel", async ({ page }) => {
    await open(page, "terminal");
    await shows(page, /\$$/);
    await panel(page).getByRole("button", { name: "새 터미널" }).click();
    const tabs = panel(page).getByRole("tab");
    await expect(tabs).toHaveCount(2);
    await expect(tabs.nth(0)).toContainText("1. dev-server");
    await expect(tabs.nth(1)).toContainText("2. dev-server");
    await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
    await shows(page, /\$$/, 1);
    await focusTerm(page);
    await page.keyboard.type("uname -a");
    await page.keyboard.press("Enter");
    await shows(page, "GNU/Linux", 1);
    expect(await screen(page, 0)).not.toContain("GNU/Linux");
    await tabs.nth(0).click();
    await expect(tabs.nth(0)).toHaveAttribute("aria-selected", "true");
    await expect(panel(page).locator(".term-view").nth(0)).toBeVisible();
    await expect(panel(page).locator(".term-view").nth(1)).toBeHidden();
    // Close both.
    await tabs.nth(1).getByRole("button", { name: "터미널 닫기" }).click();
    await expect(tabs).toHaveCount(1);
    await expect(tabs.first()).toContainText("dev-server");
    await expect(tabs.first()).not.toContainText("1.");
    await tabs.first().getByRole("button", { name: "터미널 닫기" }).click();
    await expect(panel(page)).toBeHidden();
  });

  test("dragging the top edge resizes the panel within limits and remembers the height", async ({ page }) => {
    await open(page, "terminal");
    const handle = panel(page).getByRole("separator", { name: "터미널 높이" });
    const h0 = (await panel(page).boundingBox())!.height;
    expect(Math.round(h0)).toBe(240);
    const hb = (await handle.boundingBox())!;
    await page.mouse.move(hb.x + 50, hb.y + 2);
    await page.mouse.down();
    await page.mouse.move(hb.x + 50, hb.y - 98, { steps: 4 });
    await page.mouse.up();
    await expect.poll(async () => Math.round((await panel(page).boundingBox())!.height)).toBe(340);
    // The shell is refitted to the new size.
    const rows = await page.evaluate(() => (window as unknown as { __ratatoskTerms: { rows: number }[] }).__ratatoskTerms[0].rows);
    expect(rows).toBeGreaterThan(12);
    expect(await page.evaluate(() => localStorage.getItem("ratatosk.termH"))).toBe("340");
    // Too small clamps to 120.
    const hb2 = (await handle.boundingBox())!;
    await page.mouse.move(hb2.x + 50, hb2.y + 2);
    await page.mouse.down();
    await page.mouse.move(hb2.x + 50, hb2.y + 700, { steps: 4 });
    await page.mouse.up();
    await expect.poll(async () => Math.round((await panel(page).boundingBox())!.height)).toBe(120);
  });

  test("a saved height is used on open", async ({ page }) => {
    await open(page, "terminal", { storage: { "ratatosk.termH": 180 } });
    await expect.poll(async () => Math.round((await panel(page).boundingBox())!.height)).toBe(180);
  });

  test("keys typed in the terminal do not trigger app shortcuts (Ctrl+P palette)", async ({ page }) => {
    await open(page, "terminal");
    await shows(page, /\$$/);
    await focusTerm(page);
    await page.keyboard.press("Control+p");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("combobox")).toHaveCount(0);
  });

  test("typing after the shell has exited does nothing and the panel stays usable", async ({ page }) => {
    await open(page, "terminal");
    await shows(page, /\$$/);
    await focusTerm(page);
    await page.keyboard.type("exit");
    await page.keyboard.press("Enter");
    await shows(page, "터미널이 끝났습니다.");
    await page.keyboard.type("pwd");
    await page.keyboard.press("Enter");
    expect(await screen(page)).not.toMatch(/\n\/home\/dev\/projects\/ratatosk\n/);
    await panel(page).getByRole("button", { name: "새 터미널" }).click();
    await shows(page, /\$$/, 1);
  });

  for (const chord of ["Control+v", "Control+Shift+V"]) {
    test(`${chord} pastes once, and brackets the paste when the shell asks for it`, async ({ page, context }) => {
      // Reading the clipboard is allowed here, so a second paste through navigator.clipboard would show.
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await open(page, "terminal");
      await shows(page, /\$/);
      const copy = (text: string) => page.evaluate((s) => navigator.clipboard.writeText(s), text);
      await copy("PASTEME");
      await focusTerm(page);
      await page.keyboard.press(chord);
      await shows(page, /\$ PASTEME$/);
      await page.waitForTimeout(200);
      expect(await screen(page)).toMatch(/\$ PASTEME$/);

      await page.evaluate(async () => {
        const w = window as unknown as { __sent: string; __ratatoskTerms: { write(s: string, done: () => void): void; onData(f: (s: string) => void): void }[] };
        w.__sent = "";
        w.__ratatoskTerms[0].onData((s) => (w.__sent += s));
        await new Promise<void>((done) => w.__ratatoskTerms[0].write("\x1b[?2004h", done));
      });
      await copy("one\ntwo");
      await page.keyboard.press(chord);
      await expect.poll(() => page.evaluate(() => (window as unknown as { __sent: string }).__sent)).toBe("\x1b[200~one\rtwo\x1b[201~");
    });
  }

  test("opening it again after closing the last tab starts a new shell", async ({ page }) => {
    await open(page, "terminal");
    await shows(page, /\$/);
    await panel(page).getByRole("button", { name: "터미널 닫기" }).click();
    await expect(panel(page)).toBeHidden();
    await view(page).getByRole("button", { name: "터미널", exact: true }).click();
    await expect(panel(page).getByRole("tab")).toHaveCount(1);
    await shows(page, /\$/);
    // Hiding and showing keeps that one.
    await page.keyboard.press("Control+`");
    await page.keyboard.press("Control+`");
    await expect(panel(page).getByRole("tab")).toHaveCount(1);
  });

  test("opening it throws nothing", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await open(page, "terminal");
    await shows(page, /\$/);
    // Closed right after it opened: xterm is disposed while it still starts.
    await panel(page).getByRole("button", { name: "새 터미널" }).click();
    await panel(page).getByRole("tab").nth(1).getByRole("button", { name: "터미널 닫기" }).click();
    await page.waitForTimeout(300);
    expect(errors).toEqual([]);
  });
});

test.describe("commands typed into the palette", () => {
  const palette = (page: Page) => page.getByRole("dialog", { name: "명령" });
  const type = async (page: Page, q: string) => {
    // Ctrl+P belongs to the shell while the terminal has the focus: leave it first.
    await view(page).locator(".graph-pane [role=row]").first().click();
    await page.keyboard.press("Control+p");
    await palette(page).getByRole("textbox", { name: "명령 찾기" }).fill(q);
  };

  test("runs in the docked terminal, opening it, and is offered again", async ({ page }) => {
    await open(page, "main");
    await type(page, "git status");
    await expect(palette(page).getByRole("option").first()).toHaveText(/실행: git status/);
    await page.keyboard.press("Enter");
    await expect(panel(page)).toBeVisible();
    await shows(page, /\$ git status\nOn branch feature\/graph-canvas/);
    // The same shell takes the next one.
    await type(page, "> pwd");
    await page.keyboard.press("Enter");
    await shows(page, /\$ pwd\n\/home\/dev\/projects\/ratatosk\n/);
    await expect(panel(page).getByRole("tab")).toHaveCount(1);
    // Recent commands, newest first.
    await type(page, "> ");
    await expect(palette(page).getByRole("option")).toHaveText(["pwd", "git status"]);
    await palette(page).getByRole("textbox").fill("git ");
    await expect(palette(page).getByRole("option")).toHaveText(["git status"]);
  });

  test("a half-typed line is left alone: the command gets a new terminal", async ({ page }) => {
    await open(page, "terminal");
    await shows(page, /\$$/);
    await focusTerm(page);
    await page.keyboard.type("rm -r");
    await type(page, "git status");
    await page.keyboard.press("Enter");
    await expect(panel(page).getByRole("tab")).toHaveCount(2);
    await shows(page, /\$ git status\nOn branch/, 1);
    expect(await screen(page, 0)).toMatch(/\$ rm -r$/);
  });

  test("after the last terminal was closed, one new terminal runs it", async ({ page }) => {
    await open(page, "terminal");
    await shows(page, /\$$/);
    await panel(page).getByRole("button", { name: "터미널 닫기" }).click();
    await type(page, "git status");
    await page.keyboard.press("Enter");
    await expect(panel(page).getByRole("tab")).toHaveCount(1);
    await shows(page, /\$ git status\nOn branch/);
  });
});
