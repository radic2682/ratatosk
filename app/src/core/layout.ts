// Repo screen pane widths, shared by the opening placeholder (app/RepoOpening.tsx) so a tab
// that is still opening a repo has its sidebar and right pane exactly where RepoView puts them.
import { readJson } from "./storage";

export const SIDE_KEY = "ratatosk.sideW";
export const PANEL_KEY = "ratatosk.panelW";
export const SIDE_MIN = 200;
const SIDE_MAX = 420;
const SIDE_DEFAULT = 256;
export const PANEL_MIN = 320;
const PANEL_DEFAULT = 400;

export function paneWidths(mainW: number, sideW: number | null, panelW: number | null) {
  const sideMax = Math.min(SIDE_MAX, Math.round(mainW * 0.3));
  const sideAuto = mainW < 1280 ? 220 : SIDE_DEFAULT;
  const side = Math.max(SIDE_MIN, Math.min(sideMax, num(sideW) ?? sideAuto));
  const panelMax = Math.max(PANEL_MIN, Math.round((mainW - side) * 0.5));
  const panelAuto = mainW < 1280 ? PANEL_MIN : PANEL_DEFAULT;
  const panel = Math.max(PANEL_MIN, Math.min(panelMax, num(panelW) ?? panelAuto));
  return { side, panel, sideMax, panelMax };
}

/** The widths RepoView would use right now (dragged widths are remembered in localStorage). */
export function savedPaneWidths(mainW: number) {
  return paneWidths(mainW, readJson<number | null>(SIDE_KEY, null), readJson<number | null>(PANEL_KEY, null));
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
