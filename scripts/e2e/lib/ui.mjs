// High-level UI actions for the real-app suite, on top of lib/cdp.mjs. Elements are found in the
// page by a spec close to Playwright's locators:
//   { role: "button", name: "모두 스테이징" }          accessible name, exact (or { re: "…" })
//   { sel: ".row-s", text: "topic" }                   CSS selector + text contained
//   { sel: ".f", text: "notes.txt", within: ".panel" } inside a container
//   { …, nth: 1 }                                       the second visible match
// Only visible elements match (hidden tabs are display:none). Strings are shorthand for
// { role: "button", name: s }.
import fs from "node:fs";
import path from "node:path";
import { connect, input } from "./cdp.mjs";

// Runs in the page. Kept import-free and self-contained: it is sent as source text.
function pageLib() {
  const ROLES = {
    button: 'button, [role="button"]',
    textbox: 'input:not([type=checkbox]):not([type=radio]):not([type=button]), textarea, [role="textbox"]',
    checkbox: 'input[type=checkbox], [role="checkbox"]',
    menuitem: '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]',
    tab: '[role="tab"]',
    option: '[role="option"]',
    treeitem: '[role="treeitem"]',
    row: '[role="row"]',
    dialog: '[role="dialog"], [role="alertdialog"]',
    alert: '[role="alert"]',
    status: '[role="status"]',
    menu: '[role="menu"]',
    heading: "h1, h2, h3, h4, h5, h6",
    listbox: '[role="listbox"]',
  };
  const norm = (s) => (s ?? "").replace(/\s+/g, " ").trim();
  const visible = (e) => {
    const r = e.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    const cs = getComputedStyle(e);
    return cs.visibility !== "hidden" && cs.display !== "none";
  };
  const accName = (e) => {
    const al = e.getAttribute("aria-label");
    if (al) return norm(al);
    const lb = e.getAttribute("aria-labelledby");
    if (lb) return norm(lb.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" "));
    if (e.id) {
      const l = document.querySelector(`label[for="${CSS.escape(e.id)}"]`);
      if (l) return norm(l.textContent);
    }
    const wrap = e.closest("label");
    if (wrap && wrap !== e) return norm(wrap.textContent);
    if (e.tagName === "INPUT" || e.tagName === "TEXTAREA") return norm(e.getAttribute("placeholder") || e.title || "");
    return norm(e.innerText || e.textContent || e.title || "");
  };
  const matches = (val, want) => {
    if (want === undefined) return true;
    if (typeof want === "string") return val === want;
    return new RegExp(want.re, want.flags ?? "").test(val);
  };
  const all = (spec) => {
    let roots = spec.within ? [...document.querySelectorAll(spec.within)].filter(visible) : [document];
    // withinLast: only the last visible container (the topmost dialog or menu).
    if (spec.within && spec.withinLast) roots = roots.slice(-1);
    const css = spec.role ? ROLES[spec.role] : spec.sel;
    let out = [];
    for (const r of roots) for (const e of r.querySelectorAll(css)) if (visible(e)) out.push(e);
    if (spec.role && spec.sel) out = out.filter((e) => e.matches(spec.sel));
    if (spec.name !== undefined) out = out.filter((e) => matches(accName(e), spec.name));
    if (spec.text !== undefined) out = out.filter((e) => (typeof spec.text === "string" ? norm(e.innerText).includes(spec.text) : new RegExp(spec.text.re, spec.text.flags ?? "").test(norm(e.innerText))));
    if (spec.has) out = out.filter((e) => e.querySelector(spec.has));
    return [...new Set(out)];
  };
  const one = (spec) => all(spec)[spec.nth ?? 0] ?? null;
  window.__e2e = {
    all,
    one,
    accName,
    count: (spec) => all(spec).length,
    box(spec) {
      const e = one(spec);
      if (!e) return null;
      e.scrollIntoView({ block: "center", inline: "nearest" });
      const r = e.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height, disabled: !!(e.disabled || e.getAttribute("aria-disabled") === "true") };
    },
    text: (spec) => {
      const e = one(spec);
      return e ? norm(e.innerText || e.value || "") : null;
    },
    value: (spec) => one(spec)?.value ?? null,
    attr: (spec, a) => one(spec)?.getAttribute(a) ?? null,
    focus(spec) {
      const e = one(spec);
      e?.focus();
      return !!e;
    },
  };
  return true;
}

export const ACTIVE = ".tabview:not([hidden])";

export class Ui {
  constructor(cdp, opts = {}) {
    this.cdp = cdp;
    this.in = input(cdp);
    this.shotDir = opts.shotDir;
    this.log = opts.log ?? (() => {});
  }

  static async open(opts = {}) {
    const cdp = await connect();
    const ui = new Ui(cdp, opts);
    await ui.inject();
    return ui;
  }

  async inject() {
    await this.eval(`(${pageLib.toString()})()`);
  }

  async eval(expr) {
    const r = await this.cdp.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(`page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result.value;
  }

  /** Calls window.__e2e.<fn>(...args), re-injecting after a reload. */
  async lib(fn, ...args) {
    const call = `window.__e2e ? window.__e2e.${fn}(...${JSON.stringify(args)}) : "__noinject__"`;
    let v = await this.eval(call);
    if (v === "__noinject__") {
      await this.inject();
      v = await this.eval(call);
    }
    return v;
  }

  spec(s) {
    return typeof s === "string" ? { role: "button", name: s } : s;
  }

  async waitFor(s, { timeout = 10_000, enabled = false } = {}) {
    const spec = this.spec(s);
    const until = Date.now() + timeout;
    for (;;) {
      const b = await this.lib("box", spec);
      if (b && (!enabled || !b.disabled)) return b;
      if (Date.now() > until) throw new Error(`timed out waiting for ${JSON.stringify(spec)}${b?.disabled ? " (disabled)" : ""}`);
      await sleep(120);
    }
  }

  async waitGone(s, { timeout = 10_000 } = {}) {
    const spec = this.spec(s);
    const until = Date.now() + timeout;
    while ((await this.lib("count", spec)) > 0) {
      if (Date.now() > until) throw new Error(`still there after ${timeout} ms: ${JSON.stringify(spec)}`);
      await sleep(120);
    }
  }

  /** Waits until `js` (an expression evaluated in the page) is truthy; returns its value. */
  async until(js, { timeout = 10_000, what = js } = {}) {
    const until = Date.now() + timeout;
    for (;;) {
      const v = await this.eval(js).catch(() => undefined);
      if (v) return v;
      if (Date.now() > until) throw new Error(`timed out: ${what}`);
      await sleep(150);
    }
  }

  async exists(s) {
    return (await this.lib("count", this.spec(s))) > 0;
  }

  async count(s) {
    return this.lib("count", this.spec(s));
  }

  async text(s) {
    return this.lib("text", this.spec(s));
  }

  async click(s, opts = {}) {
    const b = await this.waitFor(s, { timeout: opts.timeout, enabled: true });
    await this.in.click(b.x, b.y, { button: opts.button ?? "left", count: opts.count ?? 1, modifiers: opts.modifiers ?? 0 });
    await sleep(opts.settle ?? 150);
  }

  async dblclick(s, opts = {}) {
    return this.click(s, { ...opts, count: 2 });
  }

  async rightClick(s, opts = {}) {
    return this.click(s, { ...opts, button: "right" });
  }

  async hover(s) {
    const b = await this.waitFor(s);
    await this.in.move(b.x, b.y);
    await sleep(120);
  }

  /** Clicks a field, clears it and types `text`. */
  async fill(s, text) {
    const spec = this.spec(s);
    await this.click(spec);
    await this.in.key("Control+a");
    await this.in.key("Backspace");
    if (text) await this.in.type(text);
    await sleep(80);
  }

  async type(text) {
    await this.in.type(text);
    await sleep(60);
  }

  async key(combo, times = 1) {
    for (let i = 0; i < times; i++) await this.in.key(combo);
    await sleep(120);
  }

  async drag(fromSpec, toSpec) {
    const a = await this.waitFor(fromSpec);
    const b = await this.waitFor(toSpec);
    await this.in.drag(a, b);
    await sleep(300);
  }

  /** Context menu on an element, then a menu item by name. */
  async menu(target, item) {
    await this.rightClick(target);
    await this.click({ role: "menuitem", name: item, within: '[role="menu"]', withinLast: true });
  }

  /** Picks an item in the open menu. */
  async pick(item) {
    await this.click({ role: "menuitem", name: item, within: '[role="menu"]', withinLast: true });
  }

  /** A button in the topmost dialog. */
  async dialogButton(name, opts = {}) {
    await this.click({ role: "button", name, within: '[role="dialog"]', withinLast: true }, opts);
  }

  /** A field in the topmost dialog, by accessible name. */
  async dialogFill(name, text) {
    await this.fill({ role: "textbox", name, within: '[role="dialog"]', withinLast: true }, text);
  }

  async shot(name) {
    if (!this.shotDir) return null;
    fs.mkdirSync(this.shotDir, { recursive: true });
    const r = await this.cdp.send("Page.captureScreenshot", { format: "png" });
    const file = path.join(this.shotDir, `${name.replace(/[^\w.-]+/g, "_")}.png`);
    fs.writeFileSync(file, Buffer.from(r.data, "base64"));
    return file;
  }

  async reload() {
    await this.cdp.send("Page.reload", { ignoreCache: false });
    await sleep(800);
    await this.until("document.readyState === 'complete' && !!document.querySelector('.app')", { timeout: 30_000, what: "app after reload" });
    await this.inject();
  }

  close() {
    this.cdp.close();
  }
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
