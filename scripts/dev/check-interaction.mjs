#!/usr/bin/env node
// Interaction check for the running debug build (CDP port 9223, see cdp.mjs).
// Walks every visible interactive element on the current screen and fails when:
//   - an enabled clickable element doesn't show cursor: pointer (splitters: col-resize),
//   - a disabled control still shows the pointer,
//   - an icon-only button has neither aria-label nor data-tip,
//   - a non-interactive bar (title bar, toolbars) shows the pointer,
//   - a one-line control's text box is off its vertical center by more than 0.5px.
// Usage: node scripts/dev/check-interaction.mjs   (exit code 1 on problems)

const PORT = process.env.RATATOSK_CDP_PORT ?? '9223';

const probe = () => {
  const vis = (e) => {
    const r = e.getBoundingClientRect();
    if (r.width === 0 || r.height === 0 || r.bottom < 0 || r.top > innerHeight) return false;
    return getComputedStyle(e).visibility !== 'hidden';
  };
  const name = (e) =>
    (e.getAttribute('aria-label') || e.dataset.tip || e.innerText || e.className.toString()).replace(/\s+/g, ' ').trim().slice(0, 40);
  const problems = [];
  const clickable = [
    'button',
    'a[href]',
    '[role="tab"]',
    '[role="menuitem"]',
    '[role="menuitemradio"]',
    '[role="option"]',
    '[role="treeitem"]',
    '[role="checkbox"]',
    '.graph-pane [role="row"]',
    '.tab',
    'summary',
    'label.check, label.cb',
  ].join(',');
  const disabled = (e) => e.disabled || e.getAttribute('aria-disabled') === 'true';
  for (const e of document.querySelectorAll(clickable)) {
    if (!vis(e)) continue;
    const cur = getComputedStyle(e).cursor;
    if (e.classList.contains('splitter')) {
      if (cur !== 'col-resize' && cur !== 'row-resize') problems.push(`splitter without resize cursor: ${name(e)} (${cur})`);
      continue;
    }
    if (disabled(e)) {
      if (cur === 'pointer') problems.push(`disabled but pointer: ${name(e)}`);
      continue;
    }
    // Drag handles legitimately use grab/grabbing instead of pointer.
    const dragHandle = e.draggable || e.matches("[data-drag], .draggable, .movable, " + '[data-drag-handle], .drag-handle, [aria-roledescription="drag handle"]');
    if (dragHandle && (cur === 'grab' || cur === 'grabbing')) continue;
    if (cur !== 'pointer') problems.push(`clickable without pointer: <${e.tagName.toLowerCase()} class="${e.className}"> ${name(e)} (${cur})`);
    if (e.tagName === 'BUTTON' && !(e.innerText || '').trim() && !e.getAttribute('aria-label') && !e.dataset.tip && !e.title)
      problems.push(`icon button without label/tooltip: class="${e.className}"`);
  }
  for (const e of document.querySelectorAll('.titlebar, .toolbar, .ptabs, .side-top')) {
    if (vis(e) && getComputedStyle(e).cursor === 'pointer') problems.push(`bar shows pointer: ${e.className}`);
  }
  for (const e of document.querySelectorAll('.tb, .btn, .ptab, .tab, .pick, .chip, .badge, .hunk-btn, .mini-btn')) {
    if (!vis(e)) continue;
    const r = e.getBoundingClientRect();
    const w = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) {
      if (!n.textContent.trim()) continue;
      const rg = document.createRange();
      rg.selectNodeContents(n);
      const b = rg.getBoundingClientRect();
      if (!b.height || b.height > r.height) continue;
      // Only text that sits directly in the control's row (not in a nested badge).
      if (n.parentElement !== e && n.parentElement.getBoundingClientRect().height < r.height - 1 && n.parentElement.className) continue;
      const off = (b.top + b.bottom) / 2 - (r.top + r.bottom) / 2;
      if (Math.abs(off) > 0.5) problems.push(`text off center by ${off.toFixed(2)}px: ${name(e)}`);
      break;
    }
  }
  return [...new Set(problems)];
};

async function main() {
  const pages = (await (await fetch(`http://127.0.0.1:${PORT}/json`)).json()).filter((t) => t.type === 'page');
  if (!pages.length) throw new Error('no page target; start the debug app first');
  const ws = new WebSocket(pages[0].webSocketDebuggerUrl);
  await new Promise((ok, fail) => ((ws.onopen = ok), (ws.onerror = fail)));
  const res = await new Promise((ok) => {
    ws.onmessage = (m) => {
      const msg = JSON.parse(m.data);
      if (msg.id === 1) ok(msg.result);
    };
    ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: `(${probe})()`, returnByValue: true } }));
  });
  ws.close();
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? 'probe failed');
  const problems = res.result.value;
  for (const p of problems) console.log(p);
  console.log(problems.length ? `${problems.length} problem(s)` : 'ok');
  process.exitCode = problems.length ? 1 : 0;
}

main().catch((e) => {
  console.error(e.message);
  process.exit(2);
});
