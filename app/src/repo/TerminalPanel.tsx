// Built-in terminal (lazy chunk with xterm.js, bundled): a login shell on the repo's host, in the
// repo folder, docked under the graph. One tab per terminal; closing a tab ends its shell.
import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import "@xterm/xterm/css/xterm.css";
import { ChevronDown, Plus, SquareTerminal, X } from "lucide-react";
import { bridge, toRpcError, type TerminalPayload } from "../bridge";
import { t } from "../i18n";
import { IconButton } from "../ui/primitives";
import { cx } from "../ui/util";

const enc = new TextEncoder();
const b64 = (bytes: Uint8Array) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** Terminal colours from the theme tokens (both themes). */
function themeOf() {
  const cs = getComputedStyle(document.documentElement);
  const v = (n: string) => cs.getPropertyValue(n).trim();
  const ansi = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"].map((c) => v(`--term-${c}`));
  return {
    background: v("--term-bg"),
    foreground: v("--term-fg"),
    cursor: v("--term-cursor"),
    cursorAccent: v("--term-bg"),
    selectionBackground: v("--term-sel"),
    black: ansi[0],
    red: ansi[1],
    green: ansi[2],
    yellow: ansi[3],
    blue: ansi[4],
    magenta: ansi[5],
    cyan: ansi[6],
    white: ansi[7],
    brightBlack: ansi[0],
    brightRed: ansi[1],
    brightGreen: ansi[2],
    brightYellow: ansi[3],
    brightBlue: ansi[4],
    brightMagenta: ansi[5],
    brightCyan: ansi[6],
    brightWhite: v("--term-fg"),
  };
}

function TermView({ target, cwd, visible, theme, onExit, focusNonce }: { target: string; cwd: string; visible: boolean; theme: string; onExit: () => void; focusNonce: number }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const idRef = useRef<string | null>(null);
  const exitRef = useRef(onExit);
  exitRef.current = onExit;

  useEffect(() => {
    const el = hostRef.current!;
    const css = getComputedStyle(document.documentElement);
    const term = new Terminal({
      fontFamily: css.getPropertyValue("--mono").trim() || "monospace",
      fontSize: 12.5,
      lineHeight: 1.15,
      cursorBlink: true,
      scrollback: 5000,
      theme: themeOf(),
      allowProposedApi: false,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    // WebGL draws to a canvas, so nothing is injected at runtime. xterm's DOM renderer injects
    // <style> elements: today's CSP allows inline styles, but Tauri adds a nonce to style-src when
    // the CSP lists hashes or nonces, and then inline styles stop working (see CLAUDE.md).
    // Without WebGL we fall back to the DOM renderer.
    try {
      const gl = new WebglAddon();
      gl.onContextLoss(() => gl.dispose());
      term.loadAddon(gl);
    } catch {
      /* no WebGL */
    }
    termRef.current = term;
    fitRef.current = fit;
    // Browser tests (app/e2e) read the screen from the buffer: the WebGL renderer has no DOM rows.
    const e2eTerms = (window as unknown as { __RATATOSK_E2E__?: boolean; __ratatoskTerms?: Terminal[] });
    if (e2eTerms.__RATATOSK_E2E__) (e2eTerms.__ratatoskTerms ??= []).push(term);
    try {
      fit.fit();
    } catch {
      /* not laid out yet */
    }

    // Copy and paste: Ctrl+Shift+C / V, and Ctrl+C copies when there is a selection.
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      const k = e.key.toLowerCase();
      if ((e.ctrlKey && e.shiftKey && k === "c") || (e.ctrlKey && !e.shiftKey && k === "c" && term.hasSelection())) {
        void navigator.clipboard.writeText(term.getSelection()).catch(() => {});
        term.clearSelection();
        return false;
      }
      // Not a key for the shell. The webview's own paste event follows, and xterm pastes from that
      // (no clipboard-read permission needed), so reading the clipboard here would paste twice.
      if (e.ctrlKey && k === "v") return false;
      // Let the app have Ctrl+` (toggle) and tab switching.
      if (e.ctrlKey && (e.key === "`" || e.key === "Tab")) return false;
      return true;
    });

    // Listen before opening so no output is lost; buffer until the id is known.
    const early: TerminalPayload[] = [];
    // Buffering only lasts until terminalOpen answers; after that (or a failure, or the shell
    // exiting) other terminals' output must not pile up here.
    let opening = true;
    let alive = true;
    const handle = (p: TerminalPayload) => {
      if (p.data) term.write(unb64(p.data));
      if (p.exit) {
        term.write(`\r\n\x1b[2m${t("터미널이 끝났습니다.")}${p.exit.code !== null ? ` (${p.exit.code})` : ""}\x1b[0m\r\n`);
        idRef.current = null;
        exitRef.current();
      }
    };
    const off = bridge.onTerminal((p) => {
      if (idRef.current === null) {
        if (opening && early.length < 500) early.push(p);
      } else if (p.terminalId === idRef.current) handle(p);
    });
    bridge
      .terminalOpen(target, cwd, term.cols, term.rows)
      .then(({ terminalId }) => {
        if (!alive) {
          void bridge.terminalClose(terminalId).catch(() => {});
          return;
        }
        idRef.current = terminalId;
        opening = false;
        for (const p of early.splice(0)) if (p.terminalId === terminalId) handle(p);
      })
      .catch((e) => {
        opening = false;
        early.length = 0;
        term.write(`\x1b[31m${t("터미널을 열지 못했습니다.")}\x1b[0m ${toRpcError(e).message}\r\n`);
      });

    const data = term.onData((s) => idRef.current && void bridge.terminalWrite(idRef.current, b64(enc.encode(s))).catch(() => {}));
    const bin = term.onBinary((s) => idRef.current && void bridge.terminalWrite(idRef.current, btoa(s)).catch(() => {}));
    const resize = term.onResize(({ cols, rows }) => idRef.current && void bridge.terminalResize(idRef.current, cols, rows).catch(() => {}));
    const ro = new ResizeObserver(() => {
      if (el.offsetWidth && el.offsetHeight) {
        try {
          fit.fit();
        } catch {
          /* detached */
        }
      }
    });
    ro.observe(el);
    return () => {
      alive = false;
      ro.disconnect();
      off();
      data.dispose();
      bin.dispose();
      resize.dispose();
      if (idRef.current) void bridge.terminalClose(idRef.current).catch(() => {});
      if (e2eTerms.__ratatoskTerms) e2eTerms.__ratatoskTerms = e2eTerms.__ratatoskTerms.filter((x) => x !== term);
      // xterm's viewport syncs in a timeout set by open(), and throws if the terminal is disposed by
      // then (a tab closed at once, StrictMode's second mount): dispose after that timeout.
      term.element?.remove();
      setTimeout(() => term.dispose());
    };
  }, [target, cwd]);

  // App sets data-theme in its own effect, which runs after this child's: read the tokens a frame
  // later, or the terminal shows the previous theme (Graph.tsx waits the same way).
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      if (termRef.current) termRef.current.options.theme = themeOf();
    });
    return () => cancelAnimationFrame(id);
  }, [theme]);

  useEffect(() => {
    if (!visible) return;
    requestAnimationFrame(() => {
      try {
        fitRef.current?.fit();
      } catch {
        /* hidden */
      }
      termRef.current?.focus();
    });
  }, [visible, focusNonce]);

  return <div ref={hostRef} className="term-view" hidden={!visible} />;
}

export function TerminalPanel({
  target,
  cwd,
  hostLabel,
  theme,
  height,
  onHeight,
  onHide,
  focusNonce,
}: {
  target: string;
  cwd: string;
  hostLabel: string;
  theme: string;
  height: number;
  onHeight: (h: number) => void;
  onHide: () => void;
  focusNonce: number;
}) {
  const seq = useRef(1);
  const [tabs, setTabs] = useState<{ key: number; title: string; exited: boolean }[]>(() => [{ key: 1, title: hostLabel, exited: false }]);
  const [cur, setCur] = useState(1);

  const add = () => {
    const key = ++seq.current;
    setTabs((ts) => [...ts, { key, title: hostLabel, exited: false }]);
    setCur(key);
  };
  // Shown again after its last tab was closed: start a new shell.
  useEffect(() => {
    if (!tabs.length) add();
  }, [focusNonce]); // eslint-disable-line react-hooks/exhaustive-deps
  const close = (key: number) => {
    const rest = tabs.filter((x) => x.key !== key);
    setTabs(rest);
    if (key === cur && rest.length) setCur(rest[Math.max(0, tabs.findIndex((x) => x.key === key) - 1)].key);
    if (!rest.length) onHide();
  };

  // Drag the top edge to resize.
  const startDrag = (e: React.PointerEvent) => {
    e.preventDefault();
    const y0 = e.clientY;
    const h0 = height;
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => onHeight(h0 - (ev.clientY - y0));
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  };

  return (
    <div className="term-panel" style={{ height }}>
      <div className="term-drag" role="separator" aria-orientation="horizontal" aria-label={t("터미널 높이")} data-tip={t("끌어서 높이 조절")} onPointerDown={startDrag} />
      <div className="term-head" role="tablist" aria-label={t("터미널")}>
        <SquareTerminal size={14} className="term-ic" />
        {tabs.map((tb, i) => (
          <div key={tb.key} role="tab" tabIndex={0} aria-selected={tb.key === cur} className={cx("term-tab", tb.key === cur && "on", tb.exited && "exited")} onClick={() => setCur(tb.key)} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && setCur(tb.key)}>
            <span className="term-tab-t">{tabs.length > 1 ? `${i + 1}. ${tb.title}` : tb.title}</span>
            <button
              type="button"
              className="tab-x"
              aria-label={t("터미널 닫기")}
              data-tip={t("터미널 닫기")}
              onClick={(e) => {
                e.stopPropagation();
                close(tb.key);
              }}
            >
              <X size={12} />
            </button>
          </div>
        ))}
        <IconButton tip={t("새 터미널")} className="sm" onClick={add}>
          <Plus size={14} />
        </IconButton>
        <span className="flex1" />
        <IconButton tip={t("터미널 숨기기")} kbd="Ctrl `" className="sm" onClick={onHide}>
          <ChevronDown size={14} />
        </IconButton>
      </div>
      <div className="term-body">
        {tabs.map((tb) => (
          <TermView key={tb.key} target={target} cwd={cwd} visible={tb.key === cur} theme={theme} focusNonce={focusNonce} onExit={() => setTabs((ts) => ts.map((x) => (x.key === tb.key ? { ...x, exited: true } : x)))} />
        ))}
      </div>
    </div>
  );
}
