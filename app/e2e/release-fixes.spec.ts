// Fixes from the 0.2.0 release check: terminal theme lag,
// toolbar overflow at high zoom, tour dim over the title bar, graph scroll anchoring.
import type { Page } from "@playwright/test";
import { test, expect, open, view, menu, rows } from "./fixtures";

const addCommits = (page: Page, n: number) => page.evaluate((k) => (window as unknown as { __ratatoskMock: { addCommits(n: number): void } }).__ratatoskMock.addCommits(k), n);
const scroller = (page: Page) => view(page).locator(".grows");
const setScroll = (page: Page, y: number) => scroller(page).evaluate((el, v) => ((el as HTMLElement).scrollTop = v), y);
const getScroll = (page: Page) => scroller(page).evaluate((el) => (el as HTMLElement).scrollTop);

/** Message and viewport top of every rendered commit row. */
async function visibleRows(page: Page) {
  return scroller(page).evaluate((el) => {
    const box = el.getBoundingClientRect();
    return [...el.querySelectorAll<HTMLElement>("[role=row]")]
      .map((r) => ({
        text: r.querySelector(".c-msg")?.textContent ?? "",
        y: r.getBoundingClientRect().top - box.top,
        sel: r.getAttribute("aria-selected") === "true",
        wip: r.classList.contains("wip"),
      }))
      .filter((r) => !r.wip && r.y >= 0 && r.y < box.height);
  });
}

test.describe("graph scroll anchoring", () => {
  test("new commits above keep the selected row where it was", async ({ page }) => {
    await open(page, "main");
    await setScroll(page, 3000);
    await expect.poll(() => getScroll(page)).toBe(3000);
    const target = view(page).locator('.grows [role=row][data-d="106"]');
    await target.click();
    await expect(target).toHaveAttribute("aria-selected", "true");
    const before = (await visibleRows(page)).find((r) => r.sel)!;
    expect(before).toBeTruthy();
    await addCommits(page, 3);
    // Settle: the graph reloads, the selection is found again.
    await expect
      .poll(async () => (await visibleRows(page)).find((r) => r.sel)?.text, {
        timeout: 8000,
      })
      .toBe(before.text);
    await page.waitForTimeout(600);
    const after = (await visibleRows(page)).find((r) => r.sel)!;
    expect(after.text).toBe(before.text);
    expect(Math.abs(after.y - before.y)).toBeLessThan(2);
  });

  test("new commits above keep the top row in place when nothing is selected", async ({ page }) => {
    await open(page, "main");
    await setScroll(page, 3000);
    await expect.poll(() => getScroll(page)).toBe(3000);
    await expect.poll(async () => (await visibleRows(page)).length).toBeGreaterThan(5);
    const first = (await visibleRows(page))[1];
    await addCommits(page, 2);
    await page.waitForTimeout(1200);
    const now = await visibleRows(page);
    const same = now.find((r) => r.text === first.text);
    expect(same, "the row that was in view is still in view").toBeTruthy();
    expect(Math.abs(same!.y - first.y)).toBeLessThan(2);
  });

  test("at the top the view stays at the top", async ({ page }) => {
    await open(page, "main");
    expect(await getScroll(page)).toBe(0);
    await addCommits(page, 3);
    await expect(
      view(page)
        .locator(".grows [role=row]", { hasText: /Remote commit/ })
        .first(),
    ).toBeVisible({ timeout: 8000 });
    expect(await getScroll(page)).toBe(0);
  });
});

test.describe("terminal follows the theme", () => {
  type T = {
    options: { theme?: { background?: string; foreground?: string } };
  };
  const tokens = (page: Page) =>
    page.evaluate(() => {
      const cs = getComputedStyle(document.documentElement);
      const t = (window as unknown as { __ratatoskTerms: T[] }).__ratatoskTerms[0];
      return {
        bg: cs.getPropertyValue("--term-bg").trim(),
        fg: cs.getPropertyValue("--term-fg").trim(),
        theme: document.documentElement.dataset.theme,
        term: {
          bg: t.options.theme?.background,
          fg: t.options.theme?.foreground,
        },
      };
    });

  async function switchThrough(page: Page) {
    const seen: string[] = [];
    for (const scheme of ["dark", "light", "dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await expect(page.locator("html")).toHaveAttribute("data-theme", scheme);
      await expect
        .poll(
          async () => {
            const k = await tokens(page);
            return k.term.bg === k.bg && k.term.fg === k.fg;
          },
          {
            message: `terminal colours match the ${scheme} tokens`,
            timeout: 5000,
          },
        )
        .toBe(true);
      const k = await tokens(page);
      expect(k.bg).not.toBe("");
      seen.push(k.bg);
    }
    // The two themes really differ, so a stale terminal could not pass by accident.
    expect(seen[0]).not.toBe(seen[1]);
    expect(seen[0]).toBe(seen[2]);
  }

  test("WebGL renderer: light, dark, light, dark", async ({ page }) => {
    await open(page, "terminal");
    await expect(view(page).locator(".term-panel .xterm-screen canvas").first()).toBeAttached();
    await switchThrough(page);
  });

  test("DOM renderer (no WebGL): light, dark, light, dark", async ({ page }) => {
    await page.addInitScript(() => {
      const get = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...rest: unknown[]) {
        if (type === "webgl" || type === "webgl2" || type === "experimental-webgl") return null;
        return (get as (...a: unknown[]) => unknown).call(this, type, ...rest);
      } as typeof get;
    });
    await open(page, "terminal");
    await expect(view(page).locator(".term-panel .xterm-rows")).toBeAttached();
    await switchThrough(page);
    // The DOM renderer paints the viewport with the background itself.
    const viewport = await view(page)
      .locator(".term-panel .xterm-viewport")
      .evaluate((el) => getComputedStyle(el).backgroundColor);
    const tok = await tokens(page);
    const probe = await page.evaluate((c) => {
      const d = document.createElement("div");
      d.style.color = c;
      document.body.appendChild(d);
      const v = getComputedStyle(d).color;
      d.remove();
      return v;
    }, tok.bg);
    expect(viewport).toBe(probe);
  });
});

test.describe("first-run tour leaves the title bar alone", () => {
  test("window buttons, new-tab button and drag region take clicks while the tour runs", async ({ page }) => {
    await open(page, "tour-connect", { noTour: false, waitFor: "connect" });
    await expect(page.locator(".tour-card")).toBeVisible({ timeout: 10_000 });
    const hit = (sel: string) =>
      page.evaluate((s) => {
        const el = document.querySelector(s) as HTMLElement | null;
        if (!el) return "missing";
        const r = el.getBoundingClientRect();
        const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return top === el || el.contains(top) ? "self" : `${top?.className || top?.tagName}`;
      }, sel);
    expect(await hit('.titlebar .wc button[aria-label="최소화"]')).toBe("self");
    expect(await hit('.titlebar .wc button[aria-label="최대화"]')).toBe("self");
    expect(await hit('.titlebar .wc button[aria-label="닫기"]')).toBe("self");
    expect(await hit(".titlebar .tab-plus")).toBe("self");
    // Empty drag region of the bar.
    const bar = await page.evaluate(() => {
      const el = document.querySelector(".titlebar") as HTMLElement;
      const r = el.getBoundingClientRect();
      const x = r.left + r.width * 0.6;
      const y = r.top + r.height / 2;
      return document.elementFromPoint(x, y)?.closest(".titlebar") !== null;
    });
    expect(bar).toBe(true);
    // Below the bar the tour still swallows clicks.
    const below = await page.evaluate(() => document.elementFromPoint(300, 200)?.closest(".tour-layer") !== null);
    expect(below).toBe(true);
    // The bar's new-tab button really works: it opens a tab.
    await page.locator(".titlebar .tab-plus").click();
    await expect(page.locator(".titlebar [role=tab]")).not.toHaveCount(0);
  });

  test("the ring around a title-bar button stays inside the window", async ({ page }) => {
    await open(page, "tour-connect", { noTour: false, waitFor: "connect" });
    await expect(page.locator(".tour-card")).toBeVisible({ timeout: 10_000 });
    // Step 2 points at the settings button, which touches the window's top edge.
    await page.locator(".tour-card .btn.primary").click();
    await expect(page.locator(".tour-count")).toHaveText("2 / 2");
    // Measured once the hole has slid there: it surrounds the button and its top stays at 2px
    // or more, so the 1.5px ring drawn outside it is not cut off by the window edge.
    const fit = () =>
      page.evaluate(async () => {
        const hole = document.querySelector(".tour-hole")!;
        const first = hole.getBoundingClientRect();
        // Settled: no movement over longer than the 180ms slide.
        await new Promise((r) => setTimeout(r, 250));
        const h = hole.getBoundingClientRect();
        const b = document.querySelector('.titlebar button[aria-label="설정과 정보"]')!.getBoundingClientRect();
        const still = first.left === h.left && first.top === h.top && first.width === h.width && first.height === h.height;
        return { around: still && h.left <= b.left && h.right >= b.right && h.bottom >= b.bottom, top: Math.round(h.top), buttonTop: Math.round(b.top) };
      });
    await expect.poll(async () => (await fit()).around, { timeout: 3000 }).toBe(true);
    const f = await fit();
    // Unclamped, the 6px margin would put the hole above the window top.
    expect(f.buttonTop - 6).toBeLessThan(2);
    expect(f.top).toBeGreaterThanOrEqual(2);
  });
});

test.describe("toolbar at every zoom and width", () => {
  const tb = (page: Page) => view(page).locator(".toolbar");

  /** Overflow report: toolbar scroll width vs box, and any visible control sticking out. */
  const overflow = (page: Page) =>
    tb(page).evaluate((box) => {
      const b = box.getBoundingClientRect();
      const out: string[] = [];
      for (const el of box.querySelectorAll<HTMLElement>("*")) {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        if (r.left < b.left - 0.5 || r.right > b.right + 0.5) out.push(`${el.className || el.tagName}@${Math.round(r.left - b.left)}..${Math.round(r.right - b.left)}/${Math.round(b.width)}`);
      }
      return { scroll: box.scrollWidth, client: box.clientWidth, out };
    });

  /** A button that is on screen: inside the toolbar and the topmost element at its centre. */
  const direct = (page: Page, name: string | RegExp) =>
    tb(page)
      .getByRole("button", { name })
      .first()
      .evaluate(
        (el) => {
          const r = el.getBoundingClientRect();
          const box = el.closest(".toolbar")!.getBoundingClientRect();
          if (!r.width || r.left < box.left - 0.5 || r.right > box.right + 0.5) return false;
          const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return top === el || el.contains(top);
        },
        undefined,
        { timeout: 500 },
      )
      .catch(() => false);

  /** A ⋯ menu entry by the start of its label (checkbox items have another role). */
  const menuItem = (page: Page, name: string | RegExp) =>
    menu(page)
      .locator("[role^=menuitem]")
      .filter({
        hasText: typeof name === "string" ? new RegExp("^" + name) : name,
      })
      .first();

  const cases: { zoom: number; width: number }[] = [];
  for (const zoom of [0.8, 1, 1.25, 1.5]) for (const width of [1100, 1440]) cases.push({ zoom, width });

  for (const { zoom, width } of cases) {
    test(`zoom ${zoom * 100}% at ${width}px: nothing overflows, every action is reachable`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await open(page, "main", { storage: { "ratatosk.zoom": zoom } });
      await expect(tb(page)).toBeVisible();
      await expect.poll(async () => (await overflow(page)).out, { timeout: 5000 }).toEqual([]);
      const o = await overflow(page);
      expect(o.scroll).toBeLessThanOrEqual(o.client);

      const more = tb(page).getByRole("button", { name: "더 보기" });
      const viaMenu = async (name: string | RegExp) => {
        await more.click();
        const item = menuItem(page, name);
        await expect(item).toBeVisible();
        await expect(item).toBeEnabled();
        await page.keyboard.press("Escape");
      };
      // Stash and Pop: behind the Stash button, or in ⋯ once that is folded.
      if (await direct(page, /^Stash$/)) {
        await tb(page).getByRole("button", { name: "Stash", exact: true }).click();
        for (const name of ["Stash", "Pop"]) await expect(menu(page).getByRole("menuitem", { name, exact: true })).toBeEnabled();
        await page.keyboard.press("Escape");
      } else for (const name of ["Stash", "Pop"]) await viaMenu(name);
      // 새 브랜치 lives in the sidebar; a folded toolbar also lists it in ⋯.
      await expect(view(page).locator(".side").getByRole("button", { name: "새 브랜치" })).toBeEnabled();
      if (await more.isVisible()) await viaMenu("새 브랜치");

      for (const [direct_, menuName] of [
        [/^터미널( 숨기기)?$/, /^터미널/],
        [/^원격의 새 커밋 받아 오기/, "Fetch"],
        [/받아서 합치기|받을 커밋/, "Pull"],
        [/올리기/, "Push"],
      ] as [string | RegExp, string | RegExp][]) {
        if (!(await direct(page, direct_))) await viaMenu(menuName);
      }

      // Search: the field itself or the button that opens it; typing finds a commit.
      const field = tb(page).getByRole("textbox", { name: "커밋 검색" });
      if (!(await field.isVisible())) await tb(page).getByRole("button", { name: "커밋 검색" }).click();
      await expect(field).toBeVisible();
      await field.fill("lane");
      await expect(view(page).locator(".search-menu [role=option]").first()).toBeVisible();
      await page.keyboard.press("Escape");

      // The terminal opens from wherever its button is.
      if (await direct(page, /^터미널$/)) await tb(page).getByRole("button", { name: "터미널", exact: true }).click();
      else {
        await more.click();
        await menuItem(page, /^터미널/).click();
      }
      await expect(view(page).locator(".term-panel")).toBeVisible();
      // And nothing overflows with the menu closed and the panel open.
      expect((await overflow(page)).out).toEqual([]);
    });
  }

  test("ctrl+K opens the search at the narrowest toolbar", async ({ page }) => {
    await page.setViewportSize({ width: 1100, height: 900 });
    await open(page, "main", { storage: { "ratatosk.zoom": 1.5 } });
    await page.keyboard.press("Control+k");
    await expect(tb(page).getByRole("textbox", { name: "커밋 검색" })).toBeFocused();
  });
});
