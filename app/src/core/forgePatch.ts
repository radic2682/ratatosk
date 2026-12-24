// The hunks of one file's unified diff as a forge sends it (from the first `@@`), in the shape the
// diff view draws.
import type { DiffLine, Hunk } from "../protocol";

const HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function parsePatch(patch: string): Hunk[] {
  const out: Hunk[] = [];
  let oldNo = 0;
  let newNo = 0;
  // Lines each side of the current hunk still expects: a trailing "" isn't a context line.
  let oldLeft = 0;
  let newLeft = 0;
  for (const raw of patch.split("\n")) {
    const h = HEADER.exec(raw);
    if (h) {
      oldNo = Number(h[1]);
      newNo = Number(h[3]);
      oldLeft = h[2] === undefined ? 1 : Number(h[2]);
      newLeft = h[4] === undefined ? 1 : Number(h[4]);
      out.push({ id: `${out.length}:${raw}`, header: raw, oldStart: oldNo, oldLines: oldLeft, newStart: newNo, newLines: newLeft, complete: true, lines: [] });
      continue;
    }
    const cur = out[out.length - 1];
    if (!cur) continue;
    const text = raw.slice(1).replace(/\r$/, "");
    let line: DiffLine;
    if (raw.startsWith("\\")) line = { kind: "noNewline", oldNo: null, newNo: null, text: "" };
    else if (raw.startsWith("+") && newLeft > 0) {
      newLeft--;
      line = { kind: "add", oldNo: null, newNo: newNo++, text };
    } else if (raw.startsWith("-") && oldLeft > 0) {
      oldLeft--;
      line = { kind: "remove", oldNo: oldNo++, newNo: null, text };
    } else if (oldLeft > 0 && newLeft > 0) {
      oldLeft--;
      newLeft--;
      line = { kind: "context", oldNo: oldNo++, newNo: newNo++, text };
    } else continue;
    cur.lines.push(line);
  }
  return out;
}
