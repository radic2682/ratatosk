// What the connect screen says about a failed connect. The backend sends a sentence (what happened, what
// to do) and, after a blank line, the end of ssh's own output.
import { splitDetails } from "../core/text";
import { t } from "../i18n";

export interface ConnectError {
  /** What to do, or what went wrong, in the app's words; null when there is only raw output. */
  advice: string | null;
  /** The last line ssh (or git) wrote: usually the actual reason. */
  last: string | null;
  /** Everything it wrote, for 자세히. */
  detail: string;
}

export function connectError(message: string): ConnectError {
  const { summary, detail } = splitDetails(message);
  const lines = detail.split("\n").map((l) => l.trim()).filter(Boolean);
  // A single sentence without output is the backend's own explanation.
  if (summary === null && lines.length <= 1) return { advice: lines[0] ?? null, last: null, detail: "" };
  // The title already says that connecting failed.
  const generic = t("서버에 연결하지 못했습니다.");
  const advice = summary?.startsWith(generic) ? summary.slice(generic.length).trim() : summary;
  return { advice: advice || null, last: lines[lines.length - 1] ?? null, detail };
}
