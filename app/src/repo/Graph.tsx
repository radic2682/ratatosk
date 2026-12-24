import { Avatar } from "../ui/Avatar";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Cloud, Diamond, GitBranch, GitCommitHorizontal } from "lucide-react";
import {
  chipsOf,
  clipRadius,
  connectorSpans,
  HEAD_GLOW,
  graphScale,
  setGraphScale,
  softScale,
  columnsFor,
  edgeShape,
  GRAPH_MAX_W,
  GRAPH_MIN_W,
  CHIP_COUNT_ONLY,
  LEFT_INSET,
  dotX,
  fitColumns,
  LANE_COUNT,
  laneIndex,
  laneVar,
  laneX,
  REF_MAX,
  chipGroupWidth,
  columnBudget,
  GEO,
  lanesWidth,
  readGeometry,
  showInitials,
  shade,
  type Chip,
  type Cols,
} from "../core/graph";
import type { BisectTag } from "../core/bisect";
import { branchPath, type BranchPath } from "../core/graphPath";
import { EASE_MS, holdColumns, laneNeed, laneWindow, SETTLE_MS, tweenAt, tweenDone, type ColumnWidths, type Tween } from "../core/graphColumns";
import { usePrefs, type DateFormat } from "../core/prefs";
import { readJson, writeJson } from "../core/storage";
import { initials } from "../core/text";
import { absTime, relTime } from "../core/time";
import { avatars, updateAvatarDpr, useAvatarVersion } from "../ui/avatars";
import { useZoom } from "../ui/zoom";
import { useGraphTheme } from "../ui/graphTheme";
import { stepGraphZoom, useGraphZoom } from "../ui/graphZoom";
import { t } from "../i18n";
import type { GraphOrder, GraphRow } from "../protocol";
import { useGraphDrag, type GraphDnd, type RowDnd } from "./useGraphDrag";
import { orderLabels } from "../app/settingsText";
import { cx } from "../ui/util";
import { perfMark, perfOn } from "../core/perf";

const OVERSCAN = 10;
const MAX_VIRT = 12_000_000;
const BOTTOM_SPACE = 0; // the status bar is docked below the graph
/** The rows scroll box's scrollbar, taken from the pane width before columns are fitted. */
const SCROLLBAR = 10;
/** Lines of lanes past the graph column's edge fade out over this width. */
const FADE_W = 28;
/** Chip connectors stop this far before the node centre. */
const CONNECTOR_STOP = 14;
/** The graph column at 100% with two lanes: room for the header button. */
const GRAPH_HEAD_W = 72;
/** Wheel travel that makes one zoom step: under one mouse notch, several touchpad pinch events. */
const WHEEL_STEP = 50;

interface Palette {
  lanes: string[];
  paper: string;
  muted: string;
  onLane: string;
  font: string;
}

function readPalette(): Palette {
  const cs = getComputedStyle(document.documentElement);
  const v = (n: string) => cs.getPropertyValue(n).trim();
  // Graph sizes come from the --graph-* tokens too.
  readGeometry(v);
  return {
    lanes: Array.from({ length: LANE_COUNT }, (_, i) => v(`--lane-${i}`) || v("--accent")),
    paper: v("--paper"),
    muted: v("--text-muted"),
    onLane: v("--node-ink"),
    font: v("--font-ui") || "sans-serif",
  };
}

export interface GraphProps {
  total: number;
  hasWip: boolean;
  wipLabel: string;
  get: (i: number) => GraphRow | undefined;
  ensure: (start: number, end: number) => void;
  version: number;
  gen: number;
  /** Where a commit is now (graph row, no WIP), for keeping the view steady across reloads. */
  findRow?: (sha: string) => Promise<number | null>;
  selected: number | null;
  onSelect: (displayIndex: number) => void;
  /** Right-click / menu key on a row (display index). */
  onRowMenu?: (e: { clientX: number; clientY: number; preventDefault?: () => void }, displayIndex: number) => void;
  scrollTo: { index: number; nonce: number } | null;
  /** Row order the rows arrive in; the header button opens the order menu. */
  order?: GraphOrder;
  onOrderMenu?: (anchor: HTMLElement) => void;
  /** Drag and drop (branch chips, reordering commits); off when absent. */
  dnd?: GraphDnd;
  /** Bisect verdicts by sha, shown as chips before the message. */
  marks?: ReadonlyMap<string, BisectTag>;
  /** While bisecting: the commits still possible; every other row is dimmed. */
  candidates?: ReadonlySet<string>;
  headSha: string | null;
  headRow: number | null;
  theme: string;
  empty: React.ReactNode;
  loading: boolean;
  /** Not connected: the work-in-progress row is what was last seen, not live. */
  offline?: boolean;
}

export function Graph(p: GraphProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(800);
  const [height, setHeight] = useState(600);
  const [top, setTop] = useState(0);
  // Lanes of the rows a screen around the view (the graph column may grow toward them while
  // scrolling) and of the rows on screen (what it fits at rest); 0 until a row has loaded.
  const [laneCount, setLaneCount] = useState(0);
  const [laneVisible, setLaneVisible] = useState(0);
  // Graph zoom: GEO is scaled here, before anything below reads it.
  const gz = useGraphZoom();
  setGraphScale(gz);
  const fz = softScale(gz);
  const graphTheme = useGraphTheme();
  const [palette, setPalette] = useState<Palette>(() => readPalette());
  const avatarVersion = useAvatarVersion();

  const wipOff = p.hasWip ? 1 : 0;
  const count = p.total + wipOff;
  // 설정 → 그래프: SHA column on/off and the date format (rows re-render when it changes).
  const prefs = usePrefs();
  // Zoomed in, the chip column may grow with the chip text, and the date column widens for a full
  // date and time (relative dates, names and SHAs still fit, so the message keeps its room).
  const cols = useMemo(() => {
    const c = columnsFor(width, prefs.showSha);
    const wide = (v: number) => Math.round(v * Math.max(1, fz));
    return { ...c, refMax: wide(c.refMax), date: prefs.dateFormat === "absolute" ? wide(c.date) : c.date };
  }, [width, prefs.showSha, prefs.dateFormat, fz]);
  const [userW, setUserW] = useState<number | null>(() => readJson<number | null>("ratatosk.graphW", null));
  // Branch-chip column follows the widest chip group on screen; while scrolling it may open
  // for the chips within a screen of the view (chipAround), so it is open before they arrive.
  const [chipNeed, setChipNeed] = useState(0);
  const [chipAround, setChipAround] = useState(0);
  const measureRef = useRef<CanvasRenderingContext2D | null>(null);
  // A scroll gesture lasts until scrolling has been idle for SETTLE_MS.
  const [scrolling, setScrolling] = useState(false);
  const scrollIdle = useRef<number | null>(null);
  const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
    setTop(e.currentTarget.scrollTop);
    setScrolling(true);
    if (scrollIdle.current) clearTimeout(scrollIdle.current);
    scrollIdle.current = window.setTimeout(() => setScrolling(false), SETTLE_MS);
  };
  // Message keeps MSG_MIN; lanes get up to GRAPH_SHARE of the pane; chips take what is left.
  const fixed = cols.author + cols.date + cols.sha + SCROLLBAR;
  // Zoomed out, a repository with one or two lanes keeps the graph column wide enough for its header.
  const minW = gz < 1 ? GRAPH_HEAD_W : GRAPH_MIN_W;
  const fitFor = (chips: number, lanes = laneCount) => fitColumns({ paneW: width, fixed, laneCount: Math.max(2, lanes), chipNeed: Math.min(chips, Math.round(REF_MAX * Math.max(1, fz)), cols.refMax), graphMax: cols.graphMax, userW: userW === null ? null : Math.round(userW * gz), minW });
  // What is laid out: the fit at rest; during a scroll gesture the columns only widen
  // (graphColumns.ts). A new pane size or dragged width applies at once.
  const sizeKey = `${width}|${fixed}|${userW}|${cols.graphMax}|${cols.refMax}|${gz}`;
  const held = useRef<{ key: string; w: ColumnWidths } | null>(null);
  const prevHeld = held.current;
  const atRest = fitFor(chipNeed, laneVisible);
  const layoutW: ColumnWidths = !prevHeld || prevHeld.key !== sizeKey ? atRest : holdColumns(prevHeld.w, scrolling ? fitFor(chipAround) : atRest, { scrolling, budget: columnBudget(width, fixed) });
  held.current = { key: sizeKey, w: layoutW };
  const { refW, graphW } = layoutW;

  // Drag the right edge of the graph header to resize; double-click to go back to auto.
  const startResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const x0 = e.clientX;
    const w0 = Math.round(shown.current?.graphW ?? graphW);
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    let last = w0;
    const move = (ev: PointerEvent) => {
      last = Math.max(GRAPH_MIN_W, Math.min(GRAPH_MAX_W, w0 + ev.clientX - x0));
      setUserW(Math.round(last / gz));
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      writeJson("ratatosk.graphW", Math.round(last / gz));
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
  };
  const resetWidth = () => {
    setUserW(null);
    writeJson("ratatosk.graphW", null);
  };

  useLayoutEffect(() => {
    const el = rootRef.current!;
    const ro = new ResizeObserver(() => {
      setWidth(el.clientWidth);
      setHeight(scrollRef.current?.clientHeight ?? el.clientHeight);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    // Theme tokens apply on the next frame after data-theme flips.
    const id = requestAnimationFrame(() => setPalette(readPalette()));
    return () => cancelAnimationFrame(id);
  }, [p.theme, graphTheme]);

  // M8: Chromium caps layout heights (~33M px). Above MAX_VIRT the scroll space is
  // compressed: scrollTop maps to a real offset, and rows are placed relative to it.
  const realH = count * GEO.row + BOTTOM_SPACE;
  const virtH = Math.min(realH, MAX_VIRT);
  const ratio = realH > virtH && virtH > height ? (realH - height) / (virtH - height) : 1;
  const realTop = top * ratio;
  const offset = top - realTop;
  const first = Math.floor(realTop / GEO.row);
  const start = Math.max(0, first - OVERSCAN);
  const end = Math.min(count, first + Math.ceil(height / GEO.row) + OVERSCAN);

  useEffect(() => {
    p.ensure(Math.max(0, start - wipOff - 40), Math.max(0, end - wipOff + 40));
  }, [start, end, wipOff, p.gen, p.ensure]); // eslint-disable-line react-hooks/exhaustive-deps

  // Keep the view steady when the WIP row appears/disappears above it.
  const prevWip = useRef(p.hasWip);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && prevWip.current !== p.hasWip && el.scrollTop > 0) el.scrollTop += (p.hasWip ? GEO.row : -GEO.row) / ratio;
    prevWip.current = p.hasWip;
  }, [p.hasWip]);

  // Live updates reload the graph and new commits land above the view: keep the selected row
  // (when it is on screen) or else the top row where it was, by moving the scroll by the number
  // of rows it shifted. At the very top nothing moves, so new commits show up there.
  const seenGen = useRef(p.gen);
  const anchorNow = useRef<() => void>(() => {});
  anchorNow.current = () => {
    const el = scrollRef.current;
    if (!el || !p.findRow || el.scrollTop <= 0) return;
    const lastVisible = Math.min(count - 1, first + Math.floor((height - BOTTOM_SPACE) / GEO.row));
    const sel = p.selected;
    const d = sel !== null && sel >= wipOff && sel >= first && sel <= lastVisible ? sel : Math.max(first, wipOff);
    const sha = p.get(d - wipOff)?.sha;
    if (!sha) return;
    void p.findRow(sha).then((row) => {
      const now = scrollRef.current;
      if (row === null || !now || row + wipOff === d) return;
      now.scrollTop += ((row + wipOff - d) * GEO.row) / ratio;
    });
  };
  useLayoutEffect(() => {
    if (seenGen.current === p.gen) return;
    seenGen.current = p.gen;
    anchorNow.current();
  }, [p.gen]);

  // Graph column fits the lanes of the rows on screen and a screen above and below; how the
  // laid-out width follows that is up to holdColumns (no jumping while scrolling).
  useEffect(() => {
    const screenRows = Math.ceil(height / GEO.row) + 1;
    const visEnd = Math.min(count, first + screenRows);
    const [lo, hi] = laneWindow(first, screenRows, count);
    const around: (GraphRow | undefined)[] = [];
    for (let d = Math.max(lo, wipOff); d < hi; d++) around.push(p.get(d - wipOff));
    if (around.some(Boolean)) {
      setLaneCount(laneNeed(around));
      const vis: (GraphRow | undefined)[] = [];
      for (let d = Math.max(first, wipOff); d < visEnd; d++) vis.push(p.get(d - wipOff));
      setLaneVisible(laneNeed(vis));
    } else if (p.total === 0) setLaneCount(0);
    // Profile photos only for rows on screen (queued ones that scrolled away are dropped).
    const emails: string[] = [];
    for (let d = first; d < visEnd; d++) {
      const r = p.get(d - wipOff);
      if (r?.email) emails.push(r.email);
    }
    avatars.want(emails, { screen: true });
    // Chip column width for the rows on screen.
    if (!measureRef.current) measureRef.current = document.createElement("canvas").getContext("2d");
    const mctx = measureRef.current;
    if (mctx) mctx.font = `600 ${12 * fz}px ${palette.font}`;
    const measure = (s: string) => (mctx ? mctx.measureText(s).width : s.length * 7);
    let onScreen = 0;
    let near = 0;
    for (let d = Math.max(lo, wipOff); d < hi; d++) {
      const r = p.get(d - wipOff);
      if (!r?.refs.length) continue;
      const w = chipGroupWidth(chipsOf(r.refs), measure);
      near = Math.max(near, w);
      if (d >= first && d < visEnd) onScreen = Math.max(onScreen, w);
    }
    setChipNeed(onScreen);
    setChipAround(near);
  }, [first, height, count, p.version, wipOff, avatarVersion, gz]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(
    () => () => {
      if (scrollIdle.current) clearTimeout(scrollIdle.current);
    },
    [],
  );

  // Pixel ratio for the canvas: the device ratio (webview zoom changes it) times any CSS zoom.
  const zoom = useZoom();
  const cssZoom = () => parseFloat(document.documentElement.style.getPropertyValue("zoom")) || 1;
  const [dpr, setDpr] = useState(() => (window.devicePixelRatio || 1) * cssZoom());
  useEffect(() => setDpr((window.devicePixelRatio || 1) * cssZoom()), [zoom]);
  useEffect(() => {
    const mq = matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    updateAvatarDpr(dpr);
    const on = () => setDpr((window.devicePixelRatio || 1) * cssZoom());
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, [dpr]);

  // Widths as shown right now: they ease toward the laid-out ones over EASE_MS. They live in
  // CSS variables on the root (--gref, --ggraph) that the header, rows and canvas read, so an
  // easing frame restyles one element instead of re-rendering every row.
  const shown = useRef<ColumnWidths | null>(null);
  const tween = useRef<Tween | null>(null);
  const tweenRaf = useRef(0);
  const committed = useRef<{ key: string; seen: boolean } | null>(null);
  const drawRef = useRef<() => void>(() => {});
  const show = (w: ColumnWidths) => {
    shown.current = w;
    const el = rootRef.current;
    if (!el) return;
    el.style.setProperty("--gref", `${w.refW}px`);
    el.style.setProperty("--ggraph", `${w.graphW}px`);
  };
  const seen = laneCount > 0;
  useLayoutEffect(() => {
    const target = { refW, graphW };
    const c = committed.current;
    // Snap on first layout, before the first rows arrive, on a new pane size or dragged width,
    // and when the system asks for reduced motion.
    const snap = !shown.current || !c || c.key !== sizeKey || !c.seen || matchMedia("(prefers-reduced-motion: reduce)").matches;
    committed.current = { key: sizeKey, seen };
    cancelAnimationFrame(tweenRaf.current);
    const cur = shown.current;
    if (snap || !cur || (cur.refW === refW && cur.graphW === graphW)) {
      tween.current = null;
      show(target);
      drawRef.current();
      return;
    }
    tween.current = { from: cur, to: target, t0: performance.now(), dur: EASE_MS };
    const step = () => {
      const tw = tween.current;
      if (!tw) return;
      const now = performance.now();
      show(tweenAt(tw, now, dpr));
      drawRef.current();
      if (tweenDone(tw, now)) tween.current = null;
      else tweenRaf.current = requestAnimationFrame(step);
    };
    tweenRaf.current = requestAnimationFrame(step);
  }, [refW, graphW, sizeKey, seen]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => cancelAnimationFrame(tweenRaf.current), []);

  // The selected commit's branch, kept while only the view moves.
  const pathRef = useRef<{ key: string; path: BranchPath } | null>(null);

  // Draw lanes for the rendered window (style B2: filled initial disks, rounded elbows,
  // a transparent gap around every node made with an even-odd clip, not a halo).
  // Runs on every change below and on every easing frame, at the shown graph width.
  drawRef.current = () => {
    const cv = canvasRef.current;
    if (!cv) return;
    const perfT0 = perfOn() ? performance.now() : 0;
    const graphW = shown.current?.graphW ?? layoutW.graphW;
    const h = Math.max(1, (end - start) * GEO.row);
    // While easing the canvas keeps the wider of both ends so it isn't reallocated every frame.
    const tw = tween.current;
    const allocW = Math.ceil(tw ? Math.max(tw.from.graphW, tw.to.graphW) : graphW);
    const bw = Math.round(allocW * dpr);
    const bh = Math.round(h * dpr);
    if (cv.width !== bw || cv.height !== bh) {
      cv.width = bw;
      cv.height = bh;
    }
    cv.style.width = `${allocW}px`;
    cv.style.height = `${h}px`;
    const ctx = cv.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, allocW, h);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, graphW, h);
    ctx.clip();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    const k = graphScale();
    const soft = softScale();
    const fadeW = FADE_W * k;
    const col = (c: number) => palette.lanes[laneIndex(c)];
    const yOf = (d: number) => (d - start) * GEO.row + GEO.row / 2;
    const rowAt = (d: number) => (d >= wipOff && d < count ? p.get(d - wipOff) : undefined);
    // Lanes past the right edge fade out (the rows drawn here, not the whole lane window).
    let drawnLanes = 1;
    for (let d = Math.max(wipOff, start - 1); d < end; d++) {
      const r = rowAt(d);
      if (!r) continue;
      drawnLanes = Math.max(drawnLanes, r.lane + 1);
      for (const s of r.down) drawnLanes = Math.max(drawnLanes, s.from + 1, s.to + 1);
    }
    const clipped = lanesWidth(drawnLanes) > graphW + 4;
    const isHeadRow = (r: GraphRow) => r.sha === p.headSha;

    // The WIP node sits in the HEAD commit's lane, in its colour.
    const headRowData = p.hasWip && p.headRow !== null ? p.get(p.headRow) : undefined;
    const wipLane = headRowData?.lane ?? 0;
    const wipColor = headRowData ? col(headRowData.color) : palette.muted;

    // The selected commit's branch: drawn at full strength, everything else dimmed. Nothing
    // is dimmed without a selected commit, or when its branch is nowhere in the window.
    let path: BranchPath | null = null;
    if (p.selected !== null && p.selected >= wipOff) {
      const key = `${p.selected}|${p.version}|${p.gen}|${wipOff}|${p.total}`;
      if (pathRef.current?.key !== key) pathRef.current = { key, path: branchPath(rowAt, p.selected) };
      const found = pathRef.current.path;
      found.extend(Math.max(wipOff, start - 1), end);
      for (let d = start; d < end && !path; d++) if (found.nodes.has(d) || found.bands.has(d)) path = found;
    }
    const dim = path ? GEO.dim : 1;

    // Connectors from the ref chips (left column) to their node, drawn first so every lane
    // passes over them, with a small gap on both sides of each line they cross.
    for (let d = Math.max(wipOff, start); d < end; d++) {
      const r = rowAt(d);
      if (!r || r.refs.length === 0 || !chipsOf(r.refs).length) continue;
      const { x } = dotX(r.lane, graphW);
      const xEnd = x - Math.max(CONNECTOR_STOP * k, clipRadius(r.parents.length > 1, isHeadRow(r)) + 1);
      if (xEnd <= 0) continue;
      const y = yOf(d);
      const crossings: number[] = [];
      for (const s of r.down) if (s.from !== r.lane) crossings.push(laneX(s.from));
      if (p.hasWip && p.headRow !== null && d < p.headRow + wipOff) crossings.push(laneX(wipLane));
      ctx.save();
      // Across many lanes the broken line gets busy, so it steps back.
      ctx.globalAlpha = crossings.filter((cx) => cx < xEnd).length > 2 ? 0.26 : 0.4;
      ctx.strokeStyle = col(chipsOf(r.refs)[0].color);
      ctx.lineWidth = GEO.line;
      ctx.lineCap = "butt";
      ctx.beginPath();
      for (const [a, b] of connectorSpans(0, xEnd, crossings, GEO.line / 2 + 1.5, 5)) {
        ctx.moveTo(a, y);
        ctx.lineTo(b, y);
      }
      ctx.stroke();
      ctx.restore();
    }

    // Holes around nodes (one row of margin each side so edges entering the window are clipped too).
    // A pinned dot (lane past the right edge) gets its hole where it is drawn.
    const lo = Math.max(0, start - 1);
    const hi = Math.min(count, end + 1);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, -2 * GEO.row, graphW, h + 4 * GEO.row);
    for (let d = lo; d < hi; d++) {
      let x: number;
      let rad: number;
      if (d < wipOff) {
        x = laneX(wipLane);
        rad = GEO.node + GEO.gap;
      } else {
        const r = rowAt(d);
        if (!r) continue;
        x = dotX(r.lane, graphW).x;
        rad = clipRadius(r.parents.length > 1, isHeadRow(r));
      }
      const y = yOf(d);
      ctx.moveTo(x + rad, y);
      ctx.arc(x, y, rad, 0, Math.PI * 2);
    }
    ctx.clip("evenodd");

    ctx.lineWidth = GEO.line;
    // Butt caps: segments meet exactly at row boundaries (round caps would overlap there
    // and thicken the anti-aliased edge into a visible bump); ends at nodes sit in the clip hole.
    ctx.lineCap = "butt";

    // WIP: dashed line from the WIP node down to the HEAD commit.
    if (p.hasWip && p.headRow !== null && start <= p.headRow + wipOff) {
      ctx.save();
      ctx.globalAlpha = dim;
      ctx.setLineDash([4 * k, 3 * k]);
      // Keeps the dashes still while the drawn window moves.
      ctx.lineDashOffset = start === 0 ? 0 : (start - 1) * GEO.row;
      ctx.lineWidth = GEO.line;
      ctx.strokeStyle = wipColor;
      ctx.beginPath();
      ctx.moveTo(laneX(wipLane), start === 0 ? yOf(0) : -GEO.row);
      ctx.lineTo(laneX(wipLane), yOf(p.headRow + wipOff));
      ctx.stroke();
      ctx.restore();
    }

    // Edges: row d's `down` segments span to row d+1; include the row above the window.
    // Straight lines first, then lane changes, so a horizontal run is drawn over the lanes it
    // crosses as one continuous line (those lanes are cut around it). With a selected branch
    // its segments are drawn last, on top and thicker.
    for (const pass of path ? [0, 1, 2, 3] : [0, 1])
      for (let d = Math.max(wipOff, start - 1); d < end; d++) {
        const r = rowAt(d);
        if (!r) continue;
        const next = rowAt(d + 1);
        const y = yOf(d);
        const yb = y + GEO.row;
        for (const s of r.down) {
          if ((s.from === s.to) !== (pass % 2 === 0)) continue;
          const band = path?.bands.get(d);
          const lit = !!band && band.from === s.from && band.to === s.to;
          if (path && lit !== pass > 1) continue;
          const x1 = laneX(s.from);
          const x2 = laneX(s.to);
          // A join: this line ends on the column of a line that runs straight through the band.
          const joins = s.from !== s.to && r.down.some((o) => o !== s && o.from === s.to && o.to === s.to);
          const shape = edgeShape(s.from, s.to, r.lane, next ? next.lane : null, joins);
          const dir = x2 > x1 ? 1 : -1;
          const rad = Math.min(GEO.elbow, Math.abs(x2 - x1) / (shape === "s" ? 2 : 1), GEO.row / (shape === "s" ? 4 : 2));
          ctx.save();
          // A fork edge keeps its own branch colour until it turns into the parent.
          let c = s.color;
          if (shape === "bottom") {
            if (s.from === r.lane) c = r.color;
            else c = rowAt(d - 1)?.down.find((o) => o.to === s.from)?.color ?? c;
          }
          if (shape !== "straight") {
            // Bridge: cut the lanes running straight across the horizontal run.
            const hy = shape === "top" ? y : shape === "bottom" ? yb : y + GEO.row / 2;
            const lx = Math.min(s.from, s.to);
            const hx = Math.max(s.from, s.to);
            for (const o of r.down) {
              if (o.from !== o.to || o.from <= lx || o.from >= hx) continue;
              ctx.clearRect(laneX(o.from) - GEO.line, hy - GEO.line / 2 - 2, GEO.line * 2, GEO.line + 4);
            }
          }
          ctx.strokeStyle = col(c);
          ctx.globalAlpha = lit ? 1 : dim;
          if (lit) ctx.lineWidth = GEO.line + 1;
          ctx.beginPath();
          ctx.moveTo(x1, y);
          if (shape === "straight") ctx.lineTo(x2, yb);
          else if (shape === "top") {
            ctx.lineTo(x2 - dir * rad, y);
            ctx.arcTo(x2, y, x2, y + rad, rad);
            ctx.lineTo(x2, yb);
          } else if (shape === "bottom") {
            ctx.lineTo(x1, yb - rad);
            ctx.arcTo(x1, yb, x1 + dir * rad, yb, rad);
            ctx.lineTo(x2, yb);
          } else {
            const ym = y + GEO.row / 2;
            ctx.lineTo(x1, ym - rad);
            ctx.arcTo(x1, ym, x1 + dir * rad, ym, rad);
            ctx.lineTo(x2 - dir * rad, ym);
            ctx.arcTo(x2, ym, x2, ym + rad, rad);
            ctx.lineTo(x2, yb);
          }
          ctx.stroke();
          ctx.restore();
        }
      }
    ctx.restore();

    // Lanes cut off at the right edge fade out; only lines fade, dots are drawn after this.
    if (clipped) {
      ctx.save();
      ctx.globalCompositeOperation = "destination-out";
      const g = ctx.createLinearGradient(graphW - fadeW, 0, graphW, 0);
      g.addColorStop(0, "rgba(0,0,0,0)");
      g.addColorStop(1, "rgba(0,0,0,1)");
      ctx.fillStyle = g;
      ctx.fillRect(graphW - fadeW, 0, fadeW, h);
      ctx.restore();
    }

    // Nodes on top.
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    for (let d = start; d < end; d++) {
      const y = yOf(d);
      if (d < wipOff) {
        ctx.save();
        // A whole number of dashes around the circle, so there is no seam.
        const dash = (Math.PI * (GEO.node - GEO.line / 2)) / 8;
        ctx.setLineDash([dash, dash]);
        ctx.lineWidth = GEO.line;
        ctx.globalAlpha = dim;
        ctx.strokeStyle = wipColor;
        ctx.beginPath();
        ctx.arc(laneX(wipLane), y, GEO.node - GEO.line / 2, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
        continue;
      }
      const r = rowAt(d);
      if (!r) continue;
      const { x, pinned } = dotX(r.lane, graphW);
      const c = col(r.color);
      const merge = r.parents.length > 1;
      const alpha = (!path || path.nodes.has(d) ? 1 : GEO.dim) * (p.candidates && !p.candidates.has(r.sha) ? RULED_OUT : 1);
      ctx.globalAlpha = alpha;
      if (pinned) {
        // The commit's lane is past the edge: keep its dot in view and point right.
        ctx.save();
        ctx.strokeStyle = c;
        ctx.lineWidth = 1.75 * soft;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        const ax = x + GEO.node + 3 * k;
        ctx.beginPath();
        ctx.moveTo(ax, y - 3.5 * k);
        ctx.lineTo(ax + 3.5 * k, y);
        ctx.lineTo(ax, y + 3.5 * k);
        ctx.stroke();
        ctx.restore();
      }
      if (isHeadRow(r)) {
        // HEAD stays prominent even off the selected branch: a soft glow under a solid ring.
        const ring = merge ? GEO.ringMerge : GEO.ring;
        ctx.strokeStyle = c;
        ctx.beginPath();
        ctx.arc(x, y, ring, 0, Math.PI * 2);
        const headAlpha = p.candidates && !p.candidates.has(r.sha) ? alpha : Math.max(alpha, 0.75);
        ctx.globalAlpha = headAlpha * 0.28;
        ctx.lineWidth = HEAD_GLOW * 2 * k;
        ctx.stroke();
        ctx.globalAlpha = headAlpha;
        ctx.lineWidth = 2.5 * soft;
        ctx.stroke();
        ctx.globalAlpha = alpha;
      }
      if (merge) {
        // A small hollow ring: reads as a join, not as a commit of its own.
        ctx.strokeStyle = c;
        ctx.lineWidth = GEO.line;
        ctx.beginPath();
        ctx.arc(x, y, GEO.merge - GEO.line / 2, 0, Math.PI * 2);
        ctx.stroke();
        continue;
      }
      const photo = avatars.bitmap(r.email);
      if (photo) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(x, y, GEO.node, 0, Math.PI * 2);
        ctx.clip();
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(photo, x - GEO.node, y - GEO.node, GEO.node * 2, GEO.node * 2);
        ctx.restore();
        continue;
      }
      const g = ctx.createLinearGradient(x, y - GEO.node, x, y + GEO.node);
      g.addColorStop(0, c);
      g.addColorStop(1, shade(c, 14));
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.arc(x, y, GEO.node, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = palette.onLane;
      if (showInitials()) {
        ctx.font = `700 ${GEO.initials}px ${palette.font}`;
        ctx.fillText(initials(r.author), x, y + GEO.initials * 0.36);
      }
    }
    ctx.restore();
    if (perfT0) perfMark("draw", performance.now() - perfT0, { rows: end - start, start, w: graphW });
  };
  useLayoutEffect(() => drawRef.current(), [start, end, palette, p.version, p.hasWip, p.headSha, p.headRow, p.selected, p.candidates, wipOff, dpr, count, avatarVersion, gz]); // eslint-disable-line react-hooks/exhaustive-deps

  // Ctrl + wheel zooms the graph, one level per notch. A native listener, because React's wheel
  // events are passive and the webview would zoom the whole page too.
  const wheelAt = useRef<number | null>(null);
  useEffect(() => {
    const el = rootRef.current!;
    let travel = 0;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      e.stopPropagation();
      travel = Math.sign(e.deltaY) === Math.sign(travel) ? travel + e.deltaY : e.deltaY;
      if (Math.abs(travel) < WHEEL_STEP) return;
      const dir = travel < 0 ? 1 : -1;
      travel = 0;
      const box = scrollRef.current?.getBoundingClientRect();
      wheelAt.current = box ? Math.max(0, e.clientY - box.top) : null;
      stepGraphZoom(dir);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  // After a zoom change the row under the pointer (from the wheel), else the selected row on
  // screen, else the top row, stays where it was. A hidden tab does this once it is shown.
  const geoSeen = useRef({ gz, row: GEO.row, top: 0 });
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const was = geoSeen.current;
    if (!el || !el.clientHeight) return;
    if (was.gz !== gz) {
      let y = wheelAt.current;
      wheelAt.current = null;
      if (y === null) {
        const sel = p.selected === null ? -1 : p.selected * was.row - was.top;
        y = sel >= 0 && sel < el.clientHeight ? sel : 0;
      }
      // Keyboard and menu keep the row's top edge; the wheel keeps the point under the pointer.
      const at = (was.top + y) / was.row;
      el.scrollTop = Math.max(0, at * GEO.row - y) / ratio;
      setTop(el.scrollTop);
      geoSeen.current = { gz, row: GEO.row, top: el.scrollTop * ratio };
    } else geoSeen.current = { gz, row: GEO.row, top: realTop };
  }, [gz, realTop, height]); // eslint-disable-line react-hooks/exhaustive-deps

  // Scroll requests (jump to commit) put the row in the middle.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !p.scrollTo) return;
    const y = p.scrollTo.index * GEO.row;
    const visible = el.clientHeight - BOTTOM_SPACE;
    const cur = el.scrollTop * ratioRef.current;
    if (y < cur || y + GEO.row > cur + visible) el.scrollTop = Math.max(0, y - visible / 2 + GEO.row / 2) / ratioRef.current;
  }, [p.scrollTo]);

  const keepVisible = useCallback((d: number) => {
    const el = scrollRef.current;
    if (!el) return;
    const y = d * GEO.row;
    const visible = el.clientHeight - BOTTOM_SPACE;
    const r = ratioRef.current;
    const cur = el.scrollTop * r;
    if (y < cur) el.scrollTop = y / r;
    else if (y + GEO.row > cur + visible) el.scrollTop = (y + GEO.row - visible) / r;
  }, []);
  const ratioRef = useRef(1);
  ratioRef.current = ratio;

  const onKey = (e: React.KeyboardEvent) => {
    if (!count || e.nativeEvent.isComposing) return;
    if ((e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) && p.selected !== null && p.onRowMenu) {
      e.preventDefault();
      const box = e.currentTarget.getBoundingClientRect();
      const y = box.top + p.selected * GEO.row + offset - e.currentTarget.scrollTop + GEO.row;
      p.onRowMenu(
        {
          clientX: box.left + refW + graphW + 24,
          clientY: Math.min(box.bottom - 8, y),
        },
        p.selected,
      );
      return;
    }
    const page = Math.max(1, Math.floor((height - BOTTOM_SPACE) / GEO.row) - 1);
    const cur = p.selected ?? -1;
    let next: number;
    switch (e.key) {
      case "ArrowDown":
        next = cur + 1;
        break;
      case "ArrowUp":
        next = cur - 1;
        break;
      case "PageDown":
        next = cur + page;
        break;
      case "PageUp":
        next = cur - page;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = count - 1;
        break;
      default:
        return;
    }
    e.preventDefault();
    next = Math.max(0, Math.min(count - 1, next));
    p.onSelect(next);
    keepVisible(next);
  };

  const dragUi = useGraphDrag({
    scrollRef,
    dnd: p.dnd,
    rowAt: (d) => (d < wipOff ? undefined : p.get(d - wipOff)),
    chipOf: (d) => {
      const r = d < wipOff ? undefined : p.get(d - wipOff);
      const c = r ? chipsOf(r.refs)[0] : undefined;
      return c && chipDraggable(c) ? c : undefined;
    },
    rowH: GEO.row,
    renderChip: (c) => <RefChip r={c} max={240} />,
  });
  const dragging = dragUi.drag && dragUi.drag.src.kind === "commit" && !dragUi.drag.refuse && dragUi.drag.phase === "drag";
  const lastLine = useRef<number | null>(null);
  if (dragUi.lineD !== null) lastLine.current = dragUi.lineD;
  else if (!dragging) lastLine.current = null;

  const rows: React.ReactNode[] = [];
  for (let d = start; d < end; d++) {
    if (d < wipOff) {
      rows.push(
        <div
          key="wip"
          className={cx("grow wip", p.selected === d && "sel")}
          style={{ top: d * GEO.row + offset }}
          data-d={d}
          onClick={() => p.onSelect(d)}
          onContextMenu={p.onRowMenu ? (e) => (p.onSelect(d), p.onRowMenu!(e, d)) : undefined}
          role="row"
          aria-rowindex={d + 1}
          aria-selected={p.selected === d}
        >
          <div className="c-spacer" style={SPACER_W} />
          <div className="c-msg">
            <b>{t("작업 중")}</b> · {p.wipLabel}
          </div>
          <div className="c-auth" style={{ width: cols.author }} />
          <div className={cx("c-date", !p.offline && "live")} style={{ width: cols.date }}>
            {p.offline ? t("끊김") : t("실시간")}
          </div>
          {cols.sha > 0 && <div className="c-sha" style={{ width: cols.sha }} />}
        </div>,
      );
      continue;
    }
    rows.push(
      <Row
        key={d}
        d={d}
        dnd={dragUi.rowDnd(d)}
        movable={!!p.dnd && !dragUi.drag && p.dnd.refuse(d) === null}
        dragChips={!!p.dnd}
        y={d * GEO.row + offset}
        out={!!p.candidates && d >= wipOff && !!p.get(d - wipOff) && !p.candidates.has(p.get(d - wipOff)!.sha)}
        mark={p.marks?.get(p.get(d - wipOff)?.sha ?? "")}
        onMenu={p.onRowMenu} row={p.get(d - wipOff)} sel={p.selected === d} alt={(d - wipOff) % 2 === 1} cols={cols} refW={refW} onSelect={p.onSelect} dateFormat={prefs.dateFormat} />,
    );
  }

  // The rows follow the graph zoom; the tokens on <html> stay at 100% (the canvas reads those).
  const zoomVars = { ["--graph-row" as string]: `${GEO.row}px`, ["--gfz" as string]: fz } as React.CSSProperties;

  return (
    <div className="graph" ref={rootRef} style={gz === 1 ? undefined : zoomVars}>
      <div className="ghead">
        <div className="ghead-ref" style={REF_W}>
          {refW > 64 ? t("브랜치") : ""}
        </div>
        <div className="ghead-graph" style={GRAPH_W}>
          {p.onOrderMenu ? (
            <button
              type="button"
              className={cx("ghead-btn", p.order && p.order !== "topo" && "on")}
              aria-haspopup="menu"
              data-tip={t("그래프 순서: {order}", { order: orderLabels()[p.order ?? "topo"] })}
              onClick={(e) => p.onOrderMenu!(e.currentTarget)}
            >
              <span className="ghead-btn-t">{t("그래프")}</span>
              <ChevronDown size={12} strokeWidth={2.2} aria-hidden="true" />
            </button>
          ) : (
            t("그래프")
          )}
          <div
            className="col-resize"
            role="separator"
            aria-orientation="vertical"
            aria-label={t("그래프 칸 너비")}
            data-tip={t("끌어서 너비 조절")}
            onPointerDown={startResize}
            onDoubleClick={resetWidth}
          />
        </div>
        <div className="flex1" style={{ paddingLeft: 12 }}>
          {t("메시지")}
        </div>
        <div style={{ width: cols.author }}>{cols.authorName ? t("작성자") : ""}</div>
        <div style={{ width: cols.date }}>{t("날짜")}</div>
        {cols.sha > 0 && <div style={{ width: cols.sha }}>SHA</div>}
      </div>
      <div className="grows" ref={scrollRef} tabIndex={0} role="grid" aria-label={t("커밋 그래프")} aria-rowcount={count} onKeyDown={onKey} onPointerDown={dragUi.onPointerDown} onScroll={onScroll}>
        <div className="grows-inner" style={{ height: virtH }}>
          {rows}
          <canvas ref={canvasRef} className="gcanvas" style={{ top: start * GEO.row + offset, left: "var(--gref)" }} aria-hidden="true" />
          {dragging && lastLine.current !== null && <div className={cx("drop-line", dragUi.lineD !== null && "on")} style={{ top: lastLine.current * GEO.row + offset }} aria-hidden="true" />}
        </div>
        {p.total === 0 && !p.loading && (
          <div className="graph-empty" style={{ top: wipOff * GEO.row }}>
            {p.empty}
          </div>
        )}
      </div>
      {dragUi.overlay}
    </div>
  );
}

/** Column widths from the CSS variables the graph eases (see Graph). */
const REF_W = { width: "var(--gref)" } as const;
const GRAPH_W = { width: "var(--ggraph)" } as const;
const SPACER_W = { width: "calc(var(--gref) + var(--ggraph))" } as const;

/** Local branches and the checked-out one can be dragged (not a detached HEAD, remotes or tags). */
const chipDraggable = (c: Chip) => c.kind === "local" || (c.kind === "head" && c.name !== "HEAD");

// ───────────── one row ─────────────

const CHIP_IC = {
  head: Check,
  local: null,
  remote: Cloud,
  tag: Diamond,
} as const;

export function RefChip({ r, max, hit, drop }: { r: Chip; max?: number; hit?: "drag" | "target"; drop?: boolean }) {
  const Icon = CHIP_IC[r.kind];
  const color = laneVar(r.color);
  return (
    <span
      className={cx("ref", r.kind === "head" && "head", hit === "drag" && "draggable", drop && "drop")}
      style={{ ["--c" as string]: color, maxWidth: max }}
      data-ref={hit ? r.name : undefined}
      data-kind={hit ? r.kind : undefined}
      data-drag={hit === "drag" ? "" : undefined}
    >
      {Icon && <Icon size={r.kind === "tag" ? 10 : 12} strokeWidth={r.kind === "head" ? 3 : 2.2} fill={r.kind === "tag" ? "currentColor" : "none"} />}
      <span className="ref-t">{r.name}</span>
      {r.synced && <Cloud size={11} strokeWidth={2.2} className="ref-sync" />}
    </span>
  );
}

function bisectTagLabel(tag: BisectTag): string {
  return { bad: t("나쁨"), good: t("좋음"), skip: t("건너뜀"), test: t("테스트 중"), first: t("처음 나쁨") }[tag];
}

/** Kind icon for the count-only chip (a local branch gets the branch icon too). */
function CountIcon({ kind }: { kind: Chip["kind"] }) {
  const Icon = kind === "tag" ? Diamond : kind === "remote" ? Cloud : GitBranch;
  return <Icon size={kind === "tag" ? 10 : 12} strokeWidth={2.2} fill={kind === "tag" ? "currentColor" : "none"} />;
}

/** Alpha of the node of a commit the bisect has ruled out (the row's text: .bisect-out). */
const RULED_OUT = 0.32;

const Row = memo(function Row({
  d,
  row,
  sel,
  alt,
  cols,
  refW,
  onSelect,
  y,
  onMenu,
  dnd,
  movable,
  dragChips,
  mark,
  out,
}: {
  mark?: BisectTag;
  /** Ruled out by the bisect in progress. */
  out?: boolean;
  dnd?: RowDnd;
  /** Can be dragged to reorder (grab cursor). */
  movable?: boolean;
  /** Branch chips take part in drag and drop. */
  dragChips?: boolean;
  /** Only here so a date-format change re-renders the memoized row (relTime reads the setting). */
  dateFormat: DateFormat;
  d: number;
  row: GraphRow | undefined;
  sel: boolean;
  alt: boolean;
  cols: Cols;
  /** Laid-out chip column width (chips truncate to it); the column itself is --gref. */
  refW: number;
  onSelect: (d: number) => void;
  y: number;
  onMenu?: GraphProps["onRowMenu"];
}) {
  if (!row) {
    return (
      <div className={cx("grow loading", alt && "alt")} style={{ top: y }}>
        <div className="c-spacer" style={SPACER_W} />
        <div className="c-msg">
          <span className="sk" style={{ width: 120 + ((d * 53) % 160) }} />
        </div>
        <div className="c-auth" style={{ width: cols.author }}>
          <span className="sk" style={{ width: cols.authorName ? 70 : 18 }} />
        </div>
        <div className="c-date" style={{ width: cols.date }}>
          <span className="sk" style={{ width: 40 }} />
        </div>
        {cols.sha > 0 && <div className="c-sha" style={{ width: cols.sha }} />}
      </div>
    );
  }
  const chips = chipsOf(row.refs);
  const more = chips.length - 1;
  const countOnly = chips.length > 0 && refW < CHIP_COUNT_ONLY;
  const merge = row.parents.length > 1;
  const hit = !dragChips || !chips.length ? undefined : chipDraggable(chips[0]) ? "drag" : "target";
  return (
    <div
      className={cx("grow", sel && "sel", !sel && alt && "alt", movable && "movable", out && "bisect-out", dnd === "src" && "drag-src", dnd === "onto" && "drop-onto", dnd === "row" && "drop-row")}
      style={{ top: y }}
      data-d={d}
      onClick={() => onSelect(d)}
      onContextMenu={onMenu ? (e) => (onSelect(d), onMenu(e, d)) : undefined}
      role="row"
      aria-rowindex={d + 1}
      aria-selected={sel}
    >
      <div className="c-ref" style={REF_W}>
        {chips.length === 0 ? null : countOnly ? (
          // Too narrow for a name: one pill with how many refs point here.
          <span
            className={cx("ref more count", hit === "drag" && "draggable", dnd === "chip" && "drop")}
            style={{ ["--c" as string]: laneVar(chips[0].color) }}
            data-tip={chips.map((c) => c.name).join(", ")}
            data-ref={hit ? chips[0].name : undefined}
            data-kind={hit ? chips[0].kind : undefined}
            data-drag={hit === "drag" ? "" : undefined}
          >
            <CountIcon kind={chips[0].kind} />
            {chips.length > 1 && chips.length}
          </span>
        ) : (
          <RefChip r={chips[0]} max={refW - LEFT_INSET - 16 - (more > 0 ? 38 : 0)} hit={hit} drop={dnd === "chip"} />
        )}
        {!countOnly && more > 0 && (
          <span
            className="ref more"
            style={{ ["--c" as string]: laneVar(chips[0].color) }}
            data-tip={chips
              .slice(1)
              .map((c) => c.name)
              .join(", ")}
          >
            +{more}
          </span>
        )}
        {chips.length > 0 && <span className="ref-link" style={{ ["--c" as string]: laneVar(chips[0].color) }} />}
      </div>
      <div style={GRAPH_W} className="c-spacer" />
      <div className={cx("c-msg", merge && "merge")} data-tip={row.summary.length > 60 ? row.summary : undefined}>
        {mark && <span className={cx("chip bchip", mark)}>{bisectTagLabel(mark)}</span>}
        {merge && <GitCommitHorizontal size={13} className="merge-ic" />}
        {row.summary}
      </div>
      <div className="c-auth" style={{ width: cols.author }} data-tip={row.email ? `${row.author} <${row.email}>` : row.author}>
        <Avatar name={row.author} email={row.email} />
        {cols.authorName && <span className="c-auth-name">{row.author}</span>}
      </div>
      <div className="c-date" style={{ width: cols.date }} data-tip={absTime(row.time)}>
        {relTime(row.time)}
      </div>
      {cols.sha > 0 && (
        <div className="c-sha mono" style={{ width: cols.sha }}>
          {row.short}
        </div>
      )}
    </div>
  );
});
