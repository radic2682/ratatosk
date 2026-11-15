// Pure helpers for drawing the commit graph.
import type { RefLabel } from "../protocol";
import { hashStr } from "./text";

export const LANE_COUNT = 8;

/**
 * Graph geometry in CSS px. The values here are the defaults; `readGeometry` replaces
 * them from the `--graph-*` tokens in ui/tokens.css, so one place controls the sizes
 * (docs/design/density.md).
 */
export const GEO = {
  row: 30,
  lane: 20,
  /** Left/right padding of the graph column; fits the HEAD ring on lane 0. */
  pad: 16,
  node: 8,
  merge: 3.5,
  ring: 12,
  ringMerge: 8,
  /** Transparent gap between a node and the lines that meet it. */
  gap: 2,
  line: 2.25,
  elbow: 9,
  initials: 7,
};
export type Geometry = typeof GEO;

const GEO_VARS: Record<keyof Geometry, string> = {
  row: "--graph-row",
  lane: "--graph-lane",
  pad: "--graph-pad",
  node: "--graph-node",
  merge: "--graph-merge",
  ring: "--graph-ring",
  ringMerge: "--graph-ring-merge",
  gap: "--graph-gap",
  line: "--graph-line",
  elbow: "--graph-elbow",
  initials: "--graph-initials",
};

/** Reads the graph tokens (numbers in px) into GEO; returns true when anything changed. */
export function readGeometry(get: (name: string) => string): boolean {
  let changed = false;
  for (const k of Object.keys(GEO_VARS) as (keyof Geometry)[]) {
    const v = parseFloat(get(GEO_VARS[k]));
    if (Number.isFinite(v) && v > 0 && GEO[k] !== v) {
      GEO[k] = v;
      changed = true;
    }
  }
  return changed;
}

/** Initials are drawn only on disks large enough to read them. */
export const showInitials = () => GEO.node >= 7;

export const laneIndex = (c: number) => ((c % LANE_COUNT) + LANE_COUNT) % LANE_COUNT;
export const laneVar = (c: number) => `var(--lane-${laneIndex(c)})`;
export const laneX = (lane: number) => GEO.pad + lane * GEO.lane;
export const avatarColor = (key: string) => laneVar(hashStr(key));

export interface Cols {
  /** Upper bound for the adaptive branch-chip column. */
  refMax: number;
  graphMax: number;
  author: number;
  authorName: boolean;
  date: number;
  sha: number;
}

/** Column widths for a graph pane `w` px wide; `showSha` is the 설정 switch (shown only when wide enough). */
export function columnsFor(w: number, showSha = true): Cols {
  return {
    refMax: w >= 1000 ? 240 : w >= 700 ? 160 : 120,
    graphMax: Math.round(Math.max(64, Math.min(240, w * 0.22))),
    author: w >= 700 ? 140 : 34,
    authorName: w >= 700,
    date: w >= 600 ? 84 : 64,
    sha: showSha && w >= 900 ? 76 : 0,
  };
}

/** Auto width never shows more than this many lanes; wider graphs fade out and the column can be dragged wider. */
export const MAX_AUTO_LANES = 12;
export const GRAPH_MIN_W = 48;
export const GRAPH_MAX_W = 640;

export function graphWidth(laneCount: number, max: number): number {
  const cap = Math.min(max, GEO.pad * 2 + MAX_AUTO_LANES * GEO.lane);
  return Math.min(cap, Math.max(48, GEO.pad * 2 + laneCount * GEO.lane));
}

/** Width needed to show every lane. */
export const lanesWidth = (laneCount: number) => GEO.pad * 2 + laneCount * GEO.lane;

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

// ───────────── drawing (style B2) ─────────────

// Default sizes (GEO holds the live values).
export const NODE_R = GEO.node;
export const MERGE_R = GEO.merge;
export const HEAD_RING = GEO.ring;
export const HEAD_RING_MERGE = GEO.ringMerge;
export const NODE_GAP = GEO.gap;
export const ELBOW = GEO.elbow;

/** Radius of the hole cut into the edge layer around a node. */
/** Photo nodes use the same disk radius and gap as initials disks: no border (style B2). */
export function clipRadius(merge: boolean, head: boolean): number {
  if (head) return (merge ? GEO.ringMerge : GEO.ring) + 1;
  return (merge ? GEO.merge : GEO.node) + GEO.gap;
}

/**
 * How a segment from lane `from` (row i) to lane `to` (row i+1) is drawn inside the row band.
 * - straight: same lane.
 * - top: leaves the row-i node sideways, then turns down into `to` (a merge edge going right).
 * - bottom: runs down `from`, then turns sideways into the row-(i+1) node (a fork edge).
 * - s: a lane shift that touches no node: down, across at mid-band, down.
 * A join (the line ends on the column of a line running straight through the band) is drawn
 * like a fork: down its own lane, then a rounded turn into that line at the bottom of the band.
 */
export type EdgeShape = "straight" | "top" | "bottom" | "s";
export function edgeShape(from: number, to: number, rowLane: number, nextLane: number | null, joins = false): EdgeShape {
  if (from === to) return "straight";
  if (joins) return "bottom";
  const leaves = from === rowLane;
  const enters = nextLane === null ? !leaves : to === nextLane;
  if (leaves && to > from) return "top";
  if (enters) return "bottom";
  if (leaves) return "top";
  return "s";
}

/** Darkens a #rrggbb or rgb() colour by `pct` percent (for the node gradient). */
export function shade(color: string, pct: number): string {
  let r = 0,
    g = 0,
    b = 0;
  const hex = /^#([0-9a-f]{6})$/i.exec(color.trim());
  const rgb = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/i.exec(color.trim());
  if (hex) {
    const n = parseInt(hex[1], 16);
    r = n >> 16;
    g = (n >> 8) & 255;
    b = n & 255;
  } else if (rgb) {
    r = +rgb[1];
    g = +rgb[2];
    b = +rgb[3];
  } else return color;
  const f = (v: number) => Math.max(0, Math.min(255, Math.round((v * (100 - pct)) / 100)));
  return `rgb(${f(r)} ${f(g)} ${f(b)})`;
}

// ───────────── adaptive branch-chip column ─────────────

/** Chip column width bounds: collapses to a gutter when no row on screen has chips. */
export const REF_GUTTER = 12;
export const REF_MAX = 240;

/**
 * Width the chip column needs for one row: left padding, the first chip (padding, icon,
 * text, synced cloud), the "+N" chip, and the connector stub. `measure` returns text width
 * in px for 600 12px UI text.
 */
export function chipGroupWidth(chips: Chip[], measure: (text: string) => number): number {
  if (!chips.length) return 0;
  const c = chips[0];
  // Canvas text metrics run a little narrower than the laid-out chip; keep some slack.
  let w = 10 + 18 + measure(c.name) * 1.06 + 6;
  if (c.kind !== "local") w += 12 + 5;
  if (c.synced) w += 12 + 5;
  if (chips.length > 1) w += 6 + 16 + measure(`+${chips.length - 1}`);
  return Math.ceil(w + 6 + 12);
}

/** Column width for the rows on screen. */
export function refColumnWidth(groups: number[], max = REF_MAX): number {
  const need = Math.max(0, ...groups);
  return need === 0 ? REF_GUTTER : Math.min(max, Math.max(REF_GUTTER, need));
}

// ───────────── compact Log encoding ─────────────
// `Log { compact: true }` answers leave out straight pass-throughs and same-color bends (see
// `GraphRow` in crates/protocol and docs/spec.md "Log pages and the compact graph encoding").
// expandCompactPage rebuilds every row's full `down` before anything draws it.

interface Seg {
  from: number;
  to: number;
  color: number;
}

/** Colors arriving at each column of the next row, from a row's full `down`; bends first, straights win. */
export function arrivingColors(down: readonly Seg[]): (number | null)[] {
  const out: (number | null)[] = [];
  for (const s of down) if (s.from !== s.to) out[s.to] = s.color;
  for (const s of down) if (s.from === s.to) out[s.to] = s.color;
  for (let i = 0; i < out.length; i++) if (out[i] === undefined) out[i] = null;
  return out;
}

/**
 * Full `down` for each row of one compact page, top to bottom (the decoding rule in the
 * protocol's GraphRow doc). `laneColors` is the page's arriving colors at its first row.
 * Returns new rows; `bends` is dropped.
 */
export function expandCompactPage<R extends { lane: number; down: Seg[]; bends?: number[] }>(laneColors: readonly (number | null)[], rows: readonly R[]): R[] {
  let arriving: readonly (number | null | undefined)[] = laneColors;
  return rows.map((row) => {
    const down: Seg[] = row.down.slice();
    const taken = new Set(row.down.map((s) => s.from));
    const b = row.bends ?? [];
    for (let k = 0; k + 2 < b.length; k += 3) {
      const [from, to, count] = [b[k], b[k + 1], b[k + 2]];
      for (let i = 0; i < count; i++) {
        down.push({ from: from + i, to: to + i, color: arriving[from + i] ?? 0 });
        taken.add(from + i);
      }
    }
    for (let c = 0; c < arriving.length; c++) {
      const color = arriving[c];
      if (color != null && c !== row.lane && !taken.has(c)) down.push({ from: c, to: c, color });
    }
    down.sort((x, y) => x.to - y.to || x.from - y.from);
    arriving = arrivingColors(down);
    const out = { ...row, down };
    delete out.bends;
    return out;
  });
}
