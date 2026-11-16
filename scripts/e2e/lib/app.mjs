// Ratatosk-specific steps shared by the real-app scenarios: tabs, connecting, opening a repo,
// panels. Selectors match the browser suite (app/e2e), so a markup change breaks both alike.
import { ACTIVE, sleep } from "./ui.mjs";
import { TARGET } from "./remote.mjs";

export const A = ACTIVE;
export const PANEL = `${A} .pane.panel`;
export const GRAPH = `${A} .graph-pane`;
export const SIDE = `${A} .side`;
export const TOOLBAR = `${A} .toolbar`;
export const DIALOG = '[role="dialog"]';

/** Opens a new tab and waits for its connect screen. */
export async function newTab(ui) {
  await ui.key("Control+t");
  await ui.waitFor({ role: "textbox", name: "ssh 주소", within: A });
}

/** Closes the active tab (Ctrl+W disconnects its session). */
export async function closeTab(ui) {
  await ui.key("Control+w");
  await sleep(300);
}

/** Closes every tab but one fresh connect tab. */
export async function closeAllTabs(ui) {
  for (let i = 0; i < 20; i++) {
    const n = await ui.count({ sel: `${A} .titlebar [role="tab"]` });
    const blank = n === 1 && (await ui.exists({ role: "textbox", name: "ssh 주소", within: A }));
    if (blank) return;
    await closeTab(ui);
  }
}

/** Connects the active (blank) tab to `target` through the free-form field; answers prompts with `answer`. */
export async function connect(ui, target = TARGET, { answer } = {}) {
  await ui.fill({ role: "textbox", name: "ssh 주소", within: A }, target);
  await ui.key("Enter");
  const until = Date.now() + 60_000;
  for (;;) {
    if (await ui.exists({ sel: `${A} .picker` })) return;
    if (await ui.exists({ role: "dialog" })) {
      if (!answer) throw new Error(`unexpected prompt: ${await ui.text({ role: "dialog" })}`);
      await answer(ui);
    }
    const err = await ui.text({ role: "alert", within: A });
    if (err) throw new Error(`connect failed: ${err}`);
    if (Date.now() > until) throw new Error("connect timed out");
    await sleep(250);
  }
}

/** In the picker: types the path, then opens it (the "이 폴더는 저장소입니다" bar). */
export async function openPath(ui, repoPath) {
  await ui.fill({ role: "textbox", name: "경로 입력", within: A }, repoPath);
  await ui.key("Enter");
  await ui.click({ role: "button", name: "열기", within: `${A} .repo-here` }, { timeout: 15_000 });
  await waitRepo(ui);
}

/** New tab → connect → open `repoPath`. */
export async function openRepo(ui, repoPath, target = TARGET) {
  await newTab(ui);
  await connect(ui, target);
  await openPath(ui, repoPath);
}

export async function waitRepo(ui, timeout = 30_000) {
  await ui.waitFor({ sel: `${GRAPH} [role="row"]` }, { timeout });
  // Status loaded (the changes list or its empty state is there).
  await ui.until(`!!document.querySelector('${PANEL}') && !document.querySelector('${PANEL} .f.skel')`, { timeout, what: "changes panel loaded" });
}

/** File row in the changes panel. `list`: "unstaged" | "staged" | undefined (first match). */
export function fileRow(name, list) {
  const within = list === "staged" ? `${PANEL} [role="listbox"][aria-label="스테이징됨"]` : list === "unstaged" ? `${PANEL} [role="listbox"][aria-label="스테이징 안 됨"]` : PANEL;
  return { sel: ".f", text: name, within };
}

/** Graph row containing `text` (a summary). */
export const graphRow = (text) => ({ sel: `${GRAPH} [role="row"]`, text });

/** Sidebar row (branch, tag, stash, remote …) whose label is exactly `name`. */
export const sideRow = (name) => ({ sel: `${SIDE} [role="treeitem"]`, text: { re: `(^|\\s)${name.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}(\\s|$)` } });

/** Toolbar button by accessible name (regex source or exact). */
export const tb = (name) => ({ role: "button", within: TOOLBAR, name: typeof name === "string" ? name : name });

/** Writes a commit message and commits (the box at the bottom of the changes panel). */
export async function commit(ui, summary, description) {
  await ui.fill({ role: "textbox", name: "커밋 메시지", within: PANEL }, summary);
  if (description) await ui.fill({ role: "textbox", name: "설명", within: PANEL }, description);
  await ui.click({ sel: `${PANEL} .cbtn` });
  await ui.until(`!document.querySelector('${PANEL} [aria-label="커밋 메시지"]')?.value`, { timeout: 20_000, what: "commit box cleared" });
}

/** Waits until a toast/progress for a streaming request is gone and no error dialog is up. */
export async function settle(ui, timeout = 60_000) {
  await ui.until(`!document.querySelector('${A} .toast.progress')`, { timeout, what: "streaming request finished" }).catch(() => {});
  await sleep(400);
  const err = await ui.text({ role: "dialog", text: { re: "못했습니다|실패" } });
  if (err) throw new Error(`error dialog: ${err.slice(0, 300)}`);
}

/** Sets per-host connect mode (localStorage prefs) and reloads the page. */
export async function setHostMode(ui, target, mode) {
  await ui.eval(`(() => { const k = "ratatosk.prefs"; const p = JSON.parse(localStorage.getItem(k) || "{}"); p.hostModes = { ...(p.hostModes || {}) }; if (${JSON.stringify(mode)} === null) delete p.hostModes[${JSON.stringify(target)}]; else p.hostModes[${JSON.stringify(target)}] = ${JSON.stringify(mode)}; localStorage.setItem(k, JSON.stringify(p)); return true; })()`);
  await ui.reload();
}

/** Turns the profiling hooks on for this page (core/perf.ts), effective after a reload. */
export async function enablePerf(ui) {
  await ui.eval(`localStorage.setItem("ratatosk.perf", "1")`);
}

/** Clicks `button` in a dialog if one shows up within `ms` (optional confirms). */
export async function confirmIf(ui, button, ms = 1500) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await ui.exists({ role: "button", name: button, within: DIALOG, withinLast: true })) {
      await ui.dialogButton(button);
      return true;
    }
    await sleep(100);
  }
  return false;
}

/** Fills a field in the topmost dialog by its label, falling back to its placeholder. */
export async function fillField(ui, label, text, placeholder) {
  const byName = { role: "textbox", name: label, within: DIALOG, withinLast: true };
  if (await ui.exists(byName)) return ui.fill(byName, text);
  if (placeholder) return ui.fill({ sel: `input[placeholder="${placeholder}"], textarea[placeholder="${placeholder}"]`, within: DIALOG, withinLast: true }, text);
  return ui.fill({ role: "textbox", within: DIALOG, withinLast: true }, text);
}

/** Builds a sandbox repo on the server and opens it in a new tab. */
export async function openSandbox(ctx, kind, name) {
  ctx.remote.sandbox(kind, name);
  await openRepo(ctx.ui, `${ctx.E}/${name}`);
  return `${ctx.E}/${name}`;
}

/** Waits until a server-side condition holds (polls `fn`, which may throw). */
export async function serverUntil(fn, what, timeout = 15_000) {
  const until = Date.now() + timeout;
  let last;
  for (;;) {
    try {
      const v = fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    if (Date.now() > until) throw new Error(`server never got there: ${what}${last ? ` (${last.message.split("\n")[0]})` : ""}`);
    await sleep(300);
  }
}
