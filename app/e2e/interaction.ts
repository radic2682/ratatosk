// The interaction probe of scripts/dev/check-interaction.mjs as a shared helper. `probe` is an
// import-free plain function: Playwright serialises it and runs it in the page, so it must not
// reference anything outside its own body. Keep it in step with the script (same rules):
//   - an enabled clickable element must show cursor: pointer (splitters: a resize cursor),
//   - a disabled control must not show the pointer,
//   - an icon-only button needs aria-label or data-tip,
//   - bars (title bar, toolbars, panel tabs) must not show the pointer,
//   - one-line control text sits on the control's vertical centre (0.5px).
import { expect, type Page } from "@playwright/test";

export const probe = (): string[] => {
  const vis = (e: Element) => {
    const r = e.getBoundingClientRect();
    if (r.width === 0 || r.height === 0 || r.bottom < 0 || r.top > innerHeight) return false;
    return getComputedStyle(e).visibility !== "hidden";
  };
  const name = (e: Element) =>
    (e.getAttribute("aria-label") || (e as HTMLElement).dataset.tip || (e as HTMLElement).innerText || e.className.toString()).replace(/\s+/g, " ").trim().slice(0, 40);
  const problems: string[] = [];
  const clickable = [
    "button",
    "a[href]",
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="menuitemradio"]',
    '[role="option"]',
    '[role="treeitem"]',
    '[role="checkbox"]',
    '.graph-pane [role="row"]',
    ".tab",
    "summary",
    "label.check, label.cb",
  ].join(",");
  const disabled = (e: Element) => (e as HTMLButtonElement).disabled || e.getAttribute("aria-disabled") === "true";
  for (const e of document.querySelectorAll(clickable)) {
    if (!vis(e)) continue;
    const cur = getComputedStyle(e).cursor;
    if (e.classList.contains("splitter")) {
      if (cur !== "col-resize" && cur !== "row-resize") problems.push(`splitter without resize cursor: ${name(e)} (${cur})`);
      continue;
    }
    if (disabled(e)) {
      if (cur === "pointer") problems.push(`disabled but pointer: ${name(e)}`);
      continue;
    }
    const h = e as HTMLElement;
    const dragHandle = h.draggable || e.matches("[data-drag], .draggable, .movable, [data-drag-handle], .drag-handle, [aria-roledescription=\"drag handle\"]");
    if (dragHandle && (cur === "grab" || cur === "grabbing")) continue;
    if (cur !== "pointer") problems.push(`clickable without pointer: <${e.tagName.toLowerCase()} class="${e.className}"> ${name(e)} (${cur})`);
    if (e.tagName === "BUTTON" && !(h.innerText || "").trim() && !e.getAttribute("aria-label") && !h.dataset.tip && !h.title)
      problems.push(`icon button without label/tooltip: class="${e.className}"`);
  }
  for (const e of document.querySelectorAll(".titlebar, .toolbar, .ptabs, .side-top")) {
    if (vis(e) && getComputedStyle(e).cursor === "pointer") problems.push(`bar shows pointer: ${e.className}`);
  }
  for (const e of document.querySelectorAll(".tb, .btn, .ptab, .tab, .pick, .chip, .badge, .hunk-btn, .mini-btn")) {
    if (!vis(e)) continue;
    const r = e.getBoundingClientRect();
    const w = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
    let n: Node | null;
    while ((n = w.nextNode())) {
      if (!n.textContent?.trim()) continue;
      const rg = document.createRange();
      rg.selectNodeContents(n);
      const b = rg.getBoundingClientRect();
      if (!b.height || b.height > r.height) continue;
      const p = n.parentElement!;
      if (p !== e && p.getBoundingClientRect().height < r.height - 1 && p.className) continue;
      const off = (b.top + b.bottom) / 2 - (r.top + r.bottom) / 2;
      if (Math.abs(off) > 0.5) problems.push(`text off center by ${off.toFixed(2)}px: ${name(e)}`);
      break;
    }
  }
  return [...new Set(problems)];
};

/** Runs the probe on the current screen; returns the problems (empty = ok). */
export const interactionProblems = (page: Page) => page.evaluate(probe);

/** Asserts the current screen has no interaction problems, listing them on failure. */
export async function expectNoInteractionProblems(page: Page) {
  expect(await interactionProblems(page)).toEqual([]);
}
