#!/usr/bin/env node
// Drives the debug build's WebView2 over the Chrome DevTools Protocol, for UI audits.
// Start the app with `npx tauri dev --config src-tauri/tauri.debug.conf.json` (port 9223), then:
//   node scripts/dev/cdp.mjs wait                      wait until the page is up
//   node scripts/dev/cdp.mjs eval "<js expression>"    print the JSON result (awaits promises)
//   node scripts/dev/cdp.mjs shot out.png [x,y,w,h]    2x screenshot, optionally clipped
//   node scripts/dev/cdp.mjs theme light|dark          emulate prefers-color-scheme
// Needs Node 22+ (global WebSocket).

const PORT = process.env.RATATOSK_CDP_PORT ?? '9223';
const [cmd, ...args] = process.argv.slice(2);

async function target() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json`);
  const pages = (await res.json()).filter((t) => t.type === 'page');
  if (!pages.length) throw new Error('no page target');
  return pages[0];
}

async function session() {
  const ws = new WebSocket((await target()).webSocketDebuggerUrl);
  await new Promise((ok, fail) => {
    ws.onopen = ok;
    ws.onerror = fail;
  });
  let id = 0;
  const waiting = new Map();
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && waiting.has(msg.id)) {
      const { ok, fail } = waiting.get(msg.id);
      waiting.delete(msg.id);
      msg.error ? fail(new Error(msg.error.message)) : ok(msg.result);
    }
  };
  const send = (method, params = {}) =>
    new Promise((ok, fail) => {
      id += 1;
      waiting.set(id, { ok, fail });
      ws.send(JSON.stringify({ id, method, params }));
    });
  return { send, close: () => ws.close() };
}

async function main() {
  if (cmd === 'wait') {
    const until = Date.now() + 180_000;
    for (;;) {
      try {
        const t = await target();
        if (t.url && !t.url.startsWith('about:')) {
          console.log(t.url);
          return;
        }
      } catch {
        /* not up yet */
      }
      if (Date.now() > until) throw new Error('timed out waiting for the app');
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  const s = await session();
  try {
    if (cmd === 'eval') {
      const r = await s.send('Runtime.evaluate', {
        expression: args[0],
        awaitPromise: true,
        returnByValue: true,
      });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'eval failed');
      console.log(JSON.stringify(r.result.value, null, 1));
    } else if (cmd === 'shot') {
      const params = { format: 'png', captureBeyondViewport: false };
      if (args[1]) {
        const [x, y, width, height] = args[1].split(',').map(Number);
        params.clip = { x, y, width, height, scale: 2 };
      } else {
        const m = await s.send('Runtime.evaluate', {
          expression: '[innerWidth, innerHeight]',
          returnByValue: true,
        });
        const [width, height] = m.result.value;
        params.clip = { x: 0, y: 0, width, height, scale: 2 };
      }
      const r = await s.send('Page.captureScreenshot', params);
      const fs = await import('node:fs');
      fs.writeFileSync(args[0], Buffer.from(r.data, 'base64'));
      console.log(args[0]);
    } else if (cmd === 'theme') {
      await s.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-color-scheme', value: args[0] }],
      });
      console.log('theme', args[0]);
    } else {
      throw new Error(`unknown command: ${cmd}`);
    }
  } finally {
    s.close();
  }
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
