import type { Page } from "@playwright/test";
import { expect, open, test, view } from "./fixtures";

// The chip and graph columns must stay calm while the graph scrolls (core/graphColumns.ts):
// within one scroll gesture no width goes back and forth (nothing narrows), so lanes and the
// message column never jump left and right; after scrolling stops they settle once, eased.

interface Sample {
  top: number;
  ref: number;
  graph: number;
  cv: number;
  msg: number;
}

/**
 * One scroll gesture driven from the page: `dy` px every animation frame for `frames` frames
 * (scroll events come every frame, so the gesture never pauses long enough to settle), sampling
 * the column geometry after each frame. Sampling stops with the gesture.
 */
function gesture(page: Page, frames: number, dy: number): Promise<Sample[]> {
  return view(page)
    .locator(".grows")
    .evaluate(
      (grid, [n, step]) =>
        new Promise<Sample[]>((done) => {
          const root = grid.closest(".graph")!;
          const out: Sample[] = [];
          const sample = () => {
            const msg = root.querySelector(".grow:not(.wip) .c-msg");
            out.push({
              top: grid.scrollTop,
              ref: root.querySelector(".ghead-ref")!.getBoundingClientRect().width,
              graph: root.querySelector(".ghead-graph")!.getBoundingClientRect().width,
              cv: root.querySelector(".gcanvas")!.getBoundingClientRect().left,
              msg: msg ? msg.getBoundingClientRect().left : NaN,
            });
          };
          let i = 0;
          const tick = () => {
            sample();
            const before = grid.scrollTop;
            grid.scrollTop += step;
            // At either end of the history the gesture is over.
            if (++i >= n || grid.scrollTop === before) return done(out);
            requestAnimationFrame(tick);
          };
          tick();
        }),
      [frames, dy] as const,
    );
}

/** Within a gesture every width and x may only grow (or stay): never back and forth. */
function expectCalm(samples: Sample[]) {
  expect(samples.length).toBeGreaterThan(20);
  expect(samples.some((s) => s.top !== samples[0].top)).toBe(true);
  const bad: string[] = [];
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1];
    const b = samples[i];
    const back = b.ref < a.ref - 0.5 || b.graph < a.graph - 0.5 || b.cv < a.cv - 0.5 || (!Number.isNaN(a.msg) && !Number.isNaN(b.msg) && b.msg < a.msg - 0.5);
    if (back) bad.push(`frame ${i}: ${JSON.stringify(a)} -> ${JSON.stringify(b)}`);
  }
  expect(bad).toEqual([]);
}

const graphW = (page: Page) => view(page).locator(".ghead-graph").evaluate((e) => Math.round(e.getBoundingClientRect().width));
const refW = (page: Page) => view(page).locator(".ghead-ref").evaluate((e) => Math.round(e.getBoundingClientRect().width));
/** Widths once scrolling has been idle long enough to settle and the easing is over. */
async function settled(page: Page) {
  let last = "";
  for (;;) {
    await page.waitForTimeout(400);
    const now = `${await refW(page)}/${await graphW(page)}`;
    if (now === last) return now;
    last = now;
  }
}

for (const preset of ["wide", "main"]) {
  test(`${preset}: column widths don't go back and forth while scrolling down and up`, async ({ page }) => {
    await open(page, preset);
    await settled(page);
    // Down past rows with chips and wide and narrow stretches of lanes, then back to the top.
    expectCalm(await gesture(page, 240, 30));
    await settled(page);
    expectCalm(await gesture(page, 400, -30));
  });
}

test("wide: after scrolling stops the columns settle to fit: chip column collapsed, graph inside its limits", async ({ page }) => {
  await open(page, "wide");
  await gesture(page, 120, 60);
  await settled(page);
  // No chips on screen down here: the chip column has collapsed to the gutter.
  expect(await refW(page)).toBeLessThan(12);
  const w = await graphW(page);
  expect(w).toBeGreaterThan(150);
  expect(w).toBeLessThanOrEqual(640);
});

test("with reduced motion the columns still hold while scrolling and settle without easing", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await open(page, "main");
  await settled(page);
  const before = await refW(page);
  expectCalm(await gesture(page, 240, 30));
  // Settle: one jump straight to the fitted widths, no in-between frames.
  const refs = await view(page)
    .locator(".ghead-ref")
    .evaluate(
      (el) =>
        new Promise<number[]>((done) => {
          const seen: number[] = [];
          const t0 = performance.now();
          const tick = () => {
            seen.push(Math.round(el.getBoundingClientRect().width));
            if (performance.now() - t0 < 1600) requestAnimationFrame(tick);
            else done([...new Set(seen)]);
          };
          tick();
        }),
    );
  expect(refs.length).toBeLessThanOrEqual(2);
  expect(refs[refs.length - 1]).toBeLessThan(before);
});
