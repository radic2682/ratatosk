#!/usr/bin/env node
// Dev aid for writing browser e2e tests: prints the DOM outline (classes, roles, labels,
// data-tip) of the mock UI at a #demo preset, and optionally a screenshot.
//   node scripts/e2e/explore.mjs "#demo=main" ".tabview:not([hidden]) .right"   [SHOT=out.png]
// Needs a Vite server on RATATOSK_E2E_PORT (default 1430): cd app && npx vite --port 1430
import { createRequire } from "node:module";
const require = createRequire(new URL("../../app/package.json", import.meta.url));
const { chromium } = require("@playwright/test");
const [hash = "", sel = "body", depth = "10"] = process.argv.slice(2);
const port = process.env.RATATOSK_E2E_PORT ?? "1430";
const b = await chromium.launch({ channel: process.env.RATATOSK_E2E_CHANNEL || undefined });
const p = await b.newPage({ viewport: { width: 1440, height: 900 } });
await p.addInitScript(() => {
  window.__RATATOSK_E2E__ = true;
  localStorage.setItem("ratatosk.tour", '{"seen":[],"dismissed":true}');
});
await p.goto(`http://localhost:${port}/${hash}`);
await p.waitForTimeout(Number(process.env.WAIT ?? 2500));
if (process.env.CLICK) for (const c of process.env.CLICK.split("||")) { await p.locator(c).first().click(); await p.waitForTimeout(500); }
const out = await p.evaluate(([s, maxD]) => {
  const walk = (e, d) => {
    if (d > maxD) return "";
    const kids = [...e.children];
    const cls = typeof e.className === "string" && e.className.trim() ? "." + e.className.trim().split(/\s+/).join(".") : "";
    const attr = (n, l = n) => (e.getAttribute(n) ? `[${l}="${e.getAttribute(n)}"]` : "");
    const txt = kids.length === 0 ? " " + (e.textContent || "").trim().slice(0, 60) : "";
    let line = "  ".repeat(d) + e.tagName.toLowerCase() + cls + attr("role") + attr("aria-label") + attr("data-tip", "tip") + attr("data-tour") + (e.disabled ? "[disabled]" : "") + txt + "\n";
    if (["svg", "canvas"].includes(e.tagName.toLowerCase())) return line;
    for (const k of kids.slice(0, 16)) line += walk(k, d + 1);
    if (kids.length > 16) line += "  ".repeat(d + 1) + `… ${kids.length - 16} more\n`;
    return line;
  };
  const root = document.querySelector(s);
  return root ? walk(root, 0) : `no match for ${s}`;
}, [sel, Number(depth)]);
console.log(out);
if (process.env.SHOT) await p.screenshot({ path: process.env.SHOT });
await b.close();
