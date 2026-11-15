// A pretend login shell for the mock bridge (browser dev, the example repo): echoes input,
// knows a few commands, and never touches the network.
import type { TerminalPayload } from "../types";

const enc = new TextEncoder();
const b64 = (s: string) => btoa(String.fromCharCode(...enc.encode(s)));
const unb64 = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s), (c) => c.charCodeAt(0)));

const G = "\x1b[32m";
const B = "\x1b[34m";
const Y = "\x1b[33m";
const R = "\x1b[31m";
const D = "\x1b[2m";
const X = "\x1b[0m";

interface Term {
  user: string;
  host: string;
  cwd: string;
  line: string;
  timer: number | null;
}

export function createMockTerminals(emit: (p: TerminalPayload) => void) {
  const terms = new Map<string, Term>();
  let seq = 0;
  const out = (id: string, s: string) => emit({ terminalId: id, data: b64(s) });
  const prompt = (t: Term) => `${G}${t.user}@${t.host}${X}:${B}${t.cwd.replace(/^\/home\/[^/]+/, "~")}${X}$ `;

  const run = (id: string, t: Term, cmd: string) => {
    const c = cmd.trim();
    if (c === "") return "";
    if (c === "pwd") return `${t.cwd}\r\n`;
    if (c === "ls") return `${B}docs${X}  ${B}src${X}  ${B}tests${X}  Cargo.toml  README.md  package.json\r\n`;
    if (c === "clear") return "\x1b[2J\x1b[H";
    if (c === "git status" || c === "git status -s" || c === "gs")
      return `On branch ${G}feature/graph-canvas${X}\r\nChanges not staged for commit:\r\n\t${R}modified:   src/graph/lanes.ts${X}\r\n\t${R}modified:   src/graph/canvas.ts${X}\r\n\r\nUntracked files:\r\n\t${R}src/components/settings/advanced/experimental/config.ts${X}\r\n\r\n`;
    if (c.startsWith("git log"))
      return [
        `${Y}8c7d6e5${X} (${B}HEAD -> feature/graph-canvas${X}) Reorder repo tabs by dragging`,
        `${Y}3f2a1b9${X} First-run connect screen draft`,
        `${Y}1d0e9f8${X} Show push failures verbatim`,
        `${Y}a4b3c2d${X} (${R}origin/feature/graph-canvas${X}) Round window corners on Windows 11`,
        `${Y}9e8f7a6${X} Tidy project layout`,
      ].join("\r\n") + "\r\n";
    if (c === "uname -a") return "Linux dev-server 6.8.0-45-generic #45-Ubuntu SMP x86_64 GNU/Linux\r\n";
    if (c === "exit") {
      window.setTimeout(() => {
        terms.delete(id);
        emit({ terminalId: id, exit: { code: 0 } });
      }, 50);
      return "logout\r\n";
    }
    return `${D}${c.split(" ")[0]}: this is the example repository's pretend shell${X}\r\n`;
  };

  return {
    async terminalOpen(target: string, cwd: string): Promise<{ terminalId: string }> {
      const id = `term${++seq}`;
      const user = target.includes("@") ? target.split("@")[0] : "dev";
      const host = target.includes(":") && !target.includes("@") ? "example" : target.replace(/^[^@]*@/, "").replace(/:\d+$/, "");
      const t: Term = { user, host: host || "example", cwd: cwd.replace(/^~/, `/home/${user}`) || `/home/${user}`, line: "", timer: null };
      terms.set(id, t);
      t.timer = window.setTimeout(() => out(id, `${D}Welcome to Ubuntu 24.04 LTS (pretend shell, no network)${X}\r\n\r\n${prompt(t)}`), 250);
      return { terminalId: id };
    },
    async terminalWrite(id: string, data: string) {
      const t = terms.get(id);
      if (!t) throw { code: "notFound", message: "no such terminal" };
      for (const ch of unb64(data)) {
        if (ch === "\r") {
          const res = run(id, t, t.line);
          t.line = "";
          out(id, `\r\n${res}${terms.has(id) ? prompt(t) : ""}`);
        } else if (ch === "\x7f") {
          if (t.line) {
            t.line = t.line.slice(0, -1);
            out(id, "\b \b");
          }
        } else if (ch === "\x03") {
          t.line = "";
          out(id, `^C\r\n${prompt(t)}`);
        } else if (ch >= " ") {
          t.line += ch;
          out(id, ch);
        }
      }
    },
    async terminalResize() {
      /* nothing to lay out */
    },
    async terminalClose(id: string) {
      const t = terms.get(id);
      if (!t) return;
      if (t.timer) clearTimeout(t.timer);
      terms.delete(id);
      emit({ terminalId: id, exit: { code: null } });
    },
  };
}
