// A small Chrome DevTools Protocol client for the debug app's WebView2 (port 9223, see
// scripts/dev/cdp.mjs). Real input events only: Input.dispatchMouseEvent / dispatchKeyEvent /
// insertText, like a person at the keyboard. Needs Node 22+ (global WebSocket).

export const PORT = process.env.RATATOSK_CDP_PORT ?? "9223";

export async function pageTarget(port = PORT) {
  const res = await fetch(`http://127.0.0.1:${port}/json`);
  const pages = (await res.json()).filter((t) => t.type === "page" && !t.url.startsWith("devtools:"));
  if (!pages.length) throw new Error(`no page target on CDP port ${port}`);
  return pages[0];
}

export async function connect(port = PORT) {
  const t = await pageTarget(port);
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((ok, fail) => {
    ws.onopen = ok;
    ws.onerror = () => fail(new Error(`cannot open ${t.webSocketDebuggerUrl}`));
  });
  let id = 0;
  const waiting = new Map();
  const listeners = new Set();
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && waiting.has(msg.id)) {
      const { ok, fail } = waiting.get(msg.id);
      waiting.delete(msg.id);
      msg.error ? fail(new Error(`${msg.error.message}`)) : ok(msg.result);
    } else if (msg.method) for (const l of listeners) l(msg);
  };
  ws.onclose = () => {
    for (const { fail } of waiting.values()) fail(new Error("CDP connection closed"));
    waiting.clear();
  };
  const send = (method, params = {}) =>
    new Promise((ok, fail) => {
      id += 1;
      waiting.set(id, { ok, fail });
      ws.send(JSON.stringify({ id, method, params }));
    });
  await send("Runtime.enable");
  await send("Page.enable");
  return { send, on: (f) => (listeners.add(f), () => listeners.delete(f)), close: () => ws.close(), url: t.url };
}

const KEYS = {
  Enter: [13, "Enter", "\r"],
  Escape: [27, "Escape"],
  Tab: [9, "Tab"],
  Backspace: [8, "Backspace"],
  Delete: [46, "Delete"],
  ArrowDown: [40, "ArrowDown"],
  ArrowUp: [38, "ArrowUp"],
  ArrowLeft: [37, "ArrowLeft"],
  ArrowRight: [39, "ArrowRight"],
  Home: [36, "Home"],
  End: [35, "End"],
  PageDown: [34, "PageDown"],
  PageUp: [33, "PageUp"],
  F10: [121, "F10"],
  ContextMenu: [93, "ContextMenu"],
  Space: [32, "Space", " "],
};
const MOD = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Shift: 8 };

/** "Control+Shift+K" → { key, code, vk, modifiers, text } */
export function parseKey(combo) {
  const parts = combo.split("+");
  const k = parts.pop();
  const modifiers = parts.reduce((m, p) => m | (MOD[p] ?? 0), 0);
  if (KEYS[k]) {
    const [vk, code, text] = KEYS[k];
    return { key: k === "Space" ? " " : k, code, vk, modifiers, text: modifiers & 2 ? undefined : text };
  }
  if (k.length === 1) {
    const up = k.toUpperCase();
    const isLetter = /[A-Z]/.test(up);
    const vk = isLetter ? up.charCodeAt(0) : { "/": 191, ",": 188, "=": 187, "-": 189, "0": 48 }[k] ?? k.charCodeAt(0);
    const code = isLetter ? `Key${up}` : /\d/.test(k) ? `Digit${k}` : { "/": "Slash", ",": "Comma", "=": "Equal", "-": "Minus" }[k] ?? k;
    const key = modifiers & 8 && isLetter ? up : k;
    return { key, code, vk, modifiers, text: modifiers & (2 | 4) ? undefined : key };
  }
  throw new Error(`unknown key ${combo}`);
}

export function input(cdp) {
  const mouse = async (type, x, y, extra = {}) => cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "none", ...extra });
  return {
    async click(x, y, { button = "left", count = 1, modifiers = 0 } = {}) {
      await mouse("mouseMoved", x, y, { modifiers });
      for (let i = 1; i <= count; i++) {
        await mouse("mousePressed", x, y, { button, clickCount: i, modifiers, buttons: button === "right" ? 2 : 1 });
        await mouse("mouseReleased", x, y, { button, clickCount: i, modifiers });
      }
    },
    async move(x, y) {
      await mouse("mouseMoved", x, y);
    },
    async drag(from, to, steps = 12) {
      await mouse("mouseMoved", from.x, from.y);
      await mouse("mousePressed", from.x, from.y, { button: "left", clickCount: 1, buttons: 1 });
      for (let i = 1; i <= steps; i++) {
        const x = from.x + ((to.x - from.x) * i) / steps;
        const y = from.y + ((to.y - from.y) * i) / steps;
        await mouse("mouseMoved", x, y, { button: "left", buttons: 1 });
        await new Promise((r) => setTimeout(r, 16));
      }
      await mouse("mouseReleased", to.x, to.y, { button: "left", clickCount: 1 });
    },
    async key(combo) {
      const k = parseKey(combo);
      const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers: k.modifiers };
      await cdp.send("Input.dispatchKeyEvent", { type: k.text ? "keyDown" : "rawKeyDown", ...base, text: k.text, unmodifiedText: k.text });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
    },
    async type(text) {
      await cdp.send("Input.insertText", { text });
    },
  };
}
