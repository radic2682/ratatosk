// Commands typed into the palette: what counts as one, and the list of recent ones (per machine).
import { readJson, writeJson } from "./storage";

export interface CmdLine {
  /** The line to send to the shell, as typed (one line, no control characters). Empty = nothing yet. */
  cmd: string;
  /** Recent commands starting with this are offered. */
  prefix: string;
}

/**
 * `git …`, or any command after a `>` or `$ ` marker. Anything else is a search for app commands
 * (null). "git" alone is still a search (it finds Gitflow); "git " starts a command.
 */
export function parseCmdLine(input: string): CmdLine | null {
  const s = input
    .replace(/[\r\n\t\u2028\u2029]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
    .trimStart();
  // "$" needs a space after it: "$EDITOR x" keeps its dollar.
  const mark = /^(>|\$(?=\s|$))\s*/.exec(s);
  if (mark) {
    const cmd = s.slice(mark[0].length).trimEnd();
    return { cmd, prefix: cmd };
  }
  if (!/^git\s/.test(s)) return null;
  const cmd = s.trimEnd();
  return cmd === "git" ? { cmd: "", prefix: "git " } : { cmd, prefix: cmd };
}

export const HISTORY_KEY = "ratatosk.cmdHistory";
export const HISTORY_MAX = 20;

/** Newest first. localStorage is untrusted: only one-line strings are kept. */
export function cmdHistory(): string[] {
  const all = readJson<unknown>(HISTORY_KEY, []);
  if (!Array.isArray(all)) return [];
  return all.filter((x): x is string => typeof x === "string" && x.length > 0 && x.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(x)).slice(0, HISTORY_MAX);
}

/** A URL with a password or token in it is never stored. */
const SECRET_URL = /[a-z][\w+.-]*:\/\/[^\s/]*:[^\s/]*@/i;

export function rememberCmd(cmd: string) {
  if (!cmd || SECRET_URL.test(cmd)) return;
  writeJson(HISTORY_KEY, [cmd, ...cmdHistory().filter((x) => x !== cmd)].slice(0, HISTORY_MAX));
}
