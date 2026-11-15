// Pure helpers for drawing the commit graph.
import type { RefLabel } from "../protocol";
import { hashStr } from "./text";

export const LANE_COUNT = 8;
export const ROW = 32;
export const LANE_GAP = 18;
export const LANE_PAD = 14;

export const laneIndex = (c: number) => ((c % LANE_COUNT) + LANE_COUNT) % LANE_COUNT;
export const laneVar = (c: number) => `var(--l${laneIndex(c)})`;
export const laneX = (lane: number) => LANE_PAD + lane * LANE_GAP;
export const avatarColor = (key: string) => laneVar(hashStr(key));

export interface Cols {
  ref: number;
  graphMax: number;
  author: number;
  authorName: boolean;
  date: number;
  sha: number;
}

/** Column widths for a graph pane `w` px wide. */
export function columnsFor(w: number): Cols {
  return {
    ref: w >= 1000 ? 190 : w >= 700 ? 132 : 112,
    graphMax: Math.round(Math.max(64, Math.min(240, w * 0.22))),
    author: w >= 700 ? 140 : 34,
    authorName: w >= 700,
    date: w >= 600 ? 84 : 64,
    sha: w >= 900 ? 76 : 0,
  };
}

/** Auto width never shows more than this many lanes; wider graphs fade out and the column can be dragged wider. */
export const MAX_AUTO_LANES = 12;
export const GRAPH_MIN_W = 48;
export const GRAPH_MAX_W = 640;

export function graphWidth(laneCount: number, max: number): number {
  const cap = Math.min(max, LANE_PAD * 2 + MAX_AUTO_LANES * LANE_GAP);
  return Math.min(cap, Math.max(64, LANE_PAD * 2 + laneCount * LANE_GAP));
}

/** Width needed to show every lane. */
export const lanesWidth = (laneCount: number) => LANE_PAD * 2 + laneCount * LANE_GAP;

export interface Chip extends RefLabel {
  /** The remote branch of the same name points here too. */
  synced?: boolean;
}

/** Folds "origin/x" into the local "x" chip when both point at the same commit. */
export function chipsOf(refs: RefLabel[]): Chip[] {
  const locals = new Set(refs.filter((r) => r.kind === "head" || r.kind === "local").map((r) => r.name));
  const synced = new Set<string>();
  const out: Chip[] = [];
  for (const r of refs) {
    if (r.kind === "remote") {
      const short = r.name.replace(/^[^/]+\//, "");
      if (locals.has(short)) {
        synced.add(short);
        continue;
      }
    }
    out.push({ ...r });
  }
  for (const c of out) if (synced.has(c.name)) c.synced = true;
  return out;
}
