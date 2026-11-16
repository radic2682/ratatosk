import { Avatar } from "../ui/Avatar";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, Cloud, Diamond, GitBranch, GitCommitHorizontal } from "lucide-react";
import {
  chipsOf,
  clipRadius,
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
  GEO,
  readGeometry,
  showInitials,
  shade,
  type Chip,
  type Cols,
} from "../core/graph";
import { usePrefs, type DateFormat } from "../core/prefs";
import { readJson, writeJson } from "../core/storage";
import { initials } from "../core/text";
import { absTime, relTime } from "../core/time";
import { avatars, updateAvatarDpr, useAvatarVersion } from "../ui/avatars";
import { useZoom } from "../ui/zoom";
import { t } from "../i18n";
import type { GraphOrder, GraphRow } from "../protocol";
import { useGraphDrag, type GraphDnd, type RowDnd } from "./useGraphDrag";
import { orderLabels } from "../app/settingsText";
import { cx } from "../ui/util";
import { perfMark, perfOn } from "../core/perf";

const OVERSCAN = 10;
const MAX_VIRT = 12_000_000;
const BOTTOM_SPACE = 60; // room for the floating status bar
/** The rows scroll box's scrollbar, taken from the pane width before columns are fitted. */
const SCROLLBAR = 10;
/** Lines of lanes past the graph column's edge fade out over this width. */
const FADE_W = 28;
/** Chip connectors stop this far before the node centre. */
const CONNECTOR_STOP = 14;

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
  headSha: string | null;
  headRow: number | null;
  theme: string;
  empty: React.ReactNode;
  loading: boolean;
}

export function Graph(p: GraphProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [width, setWidth] = useState(800);
  const [height, setHeight] = useState(600);
  const [top, setTop] = useState(0);
  const [laneMax, setLaneMax] = useState(2);
  const [palette, setPalette] = useState<Palette>(() => readPalette());
  const avatarVersion = useAvatarVersion();

  const wipOff = p.hasWip ? 1 : 0;
  const count = p.total + wipOff;
  // 설정 → 그래프: SHA column on/off and the date format (rows re-render when it changes).
  const prefs = usePrefs();
  const cols = useMemo(() => columnsFor(width, prefs.showSha), [width, prefs.showSha]);
  const [userW, setUserW] = useState<number | null>(() => readJson<number | null>("ratatosk.graphW", null));
  // Branch-chip column follows the widest chip group on screen (grows at once, shrinks after idle).
  const [chipNeed, setChipNeed] = useState(0);
  const [refShrinking, setRefShrinking] = useState(false);
  const refTimer = useRef<number | null>(null);
  const measureRef = useRef<CanvasRenderingContext2D | null>(null);
  // Message keeps MSG_MIN; lanes get up to GRAPH_SHARE of the pane; chips take what is left.
  const fit = fitColumns({ paneW: width, fixed: cols.author + cols.date + cols.sha + SCROLLBAR, laneCount: laneMax, chipNeed: Math.min(chipNeed, REF_MAX, cols.refMax), graphMax: cols.graphMax, userW });
  const { refW, graphW, clipped } = fit;

  // Drag the right edge of the graph header to resize; double-click to go back to auto.
  const startResize = (e: React.PointerEvent) => {
    e.preventDefault();
    const x0 = e.clientX;
    const w0 = graphW;
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    let last = w0;
    const move = (ev: PointerEvent) => {
      last = Math.max(GRAPH_MIN_W, Math.min(GRAPH_MAX_W, w0 + ev.clientX - x0));
      setUserW(last);
    };
    const up = () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerup", up);
      el.removeEventListener("pointercancel", up);
      writeJson("ratatosk.graphW", last);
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
  }, [p.theme]);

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

  // Graph column follows the widest row on screen: it grows at once and
  // shrinks only after scrolling has been idle for a moment (no jumping).
  const shrinkTimer = useRef<number | null>(null);
  useEffect(() => {
    const visEnd = Math.min(count, first + Math.ceil(height / GEO.row) + 1);
    let m = 1;
    for (let d = first; d < visEnd; d++) {
      const r = p.get(d - wipOff);
      if (!r) continue;
      m = Math.max(m, r.lane + 1);
      for (const s of r.down) m = Math.max(m, s.from + 1, s.to + 1);
    }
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
    if (mctx) mctx.font = `600 12px ${palette.font}`;
    const measure = (s: string) => (mctx ? mctx.measureText(s).width : s.length * 7);
    const groups: number[] = [];
    for (let d = first; d < visEnd; d++) {
      const r = p.get(d - wipOff);
      if (r?.refs.length) groups.push(chipGroupWidth(chipsOf(r.refs), measure));
    }
    const want = groups.length ? Math.max(0, ...groups) : 0;
    if (refTimer.current) clearTimeout(refTimer.current);
    if (want > chipNeed) {
      setRefShrinking(false);
      setChipNeed(want);
    } else if (want < chipNeed)
      refTimer.current = window.setTimeout(() => {
        setRefShrinking(true);
        setChipNeed(want);
      }, 400);
    if (shrinkTimer.current) clearTimeout(shrinkTimer.current);
    if (m > laneMax) setLaneMax(m);
    else if (m < laneMax) shrinkTimer.current = window.setTimeout(() => setLaneMax(m), 400);
  }, [first, height, count, p.version, wipOff, avatarVersion]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(
    () => () => {
      if (shrinkTimer.current) clearTimeout(shrinkTimer.current);
      if (refTimer.current) clearTimeout(refTimer.current);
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

  // Draw lanes for the rendered window (style B2: filled initial disks, rounded elbows,
  // a transparent gap around every node made with an even-odd clip, not a halo).
  useLayoutEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;
    const perfT0 = perfOn() ? performance.now() : 0;
    const h = Math.max(1, (end - start) * GEO.row);
    cv.width = Math.round(graphW * dpr);
    cv.height = Math.round(h * dpr);
    cv.style.width = `${graphW}px`;
    cv.style.height = `${h}px`;
    const ctx = cv.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, graphW, h);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    const col = (c: number) => palette.lanes[laneIndex(c)];
    const yOf = (d: number) => (d - start) * GEO.row + GEO.row / 2;
    const rowAt = (d: number) => (d >= wipOff && d < count ? p.get(d - wipOff) : undefined);
    const isHeadRow = (r: GraphRow) => r.sha === p.headSha;

    // The WIP node sits in the HEAD commit's lane, in its colour.
    const headRowData = p.hasWip && p.headRow !== null ? p.get(p.headRow) : undefined;
    const wipLane = headRowData?.lane ?? 0;
    const wipColor = headRowData ? col(headRowData.color) : palette.muted;

    // Connectors from the ref chips (left column) to their node, drawn first so every lane
    // passes over them: one faint continuous line, never broken into dashes by lane gaps.
    for (let d = Math.max(wipOff, start); d < end; d++) {
      const r = rowAt(d);
      if (!r || r.refs.length === 0 || !chipsOf(r.refs).length) continue;
      const { x } = dotX(r.lane, graphW);
      const xEnd = x - Math.max(CONNECTOR_STOP, clipRadius(r.parents.length > 1, isHeadRow(r)) + 1);
      if (xEnd <= 0) continue;
      const y = yOf(d);
      ctx.save();
      ctx.globalAlpha = 0.45;
      ctx.strokeStyle = col(chipsOf(r.refs)[0].color);
      ctx.lineWidth = 1.5;
      ctx.lineCap = "butt";
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(xEnd, y);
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
      ctx.setLineDash([3, 5]);
      ctx.lineWidth = 2;
      ctx.strokeStyle = wipColor;
      ctx.beginPath();
      ctx.moveTo(laneX(wipLane), start === 0 ? yOf(0) : -GEO.row);
      ctx.lineTo(laneX(wipLane), yOf(p.headRow + wipOff));
      ctx.stroke();
      ctx.restore();
    }

    // Edges: row d's `down` segments span to row d+1; include the row above the window.
    // Two passes: straight lines first, then lane changes, so a horizontal run is drawn
    // over the lanes it crosses as one continuous line.
    for (const pass of [0, 1])
      for (let d = Math.max(wipOff, start - 1); d < end; d++) {
        const r = rowAt(d);
        if (!r) continue;
        const next = rowAt(d + 1);
        const y = yOf(d);
        const yb = y + GEO.row;
        for (const s of r.down) {
          if ((s.from === s.to) !== (pass === 0)) continue;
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
          ctx.strokeStyle = col(c);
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
      const g = ctx.createLinearGradient(graphW - FADE_W, 0, graphW, 0);
      g.addColorStop(0, "rgba(0,0,0,0)");
      g.addColorStop(1, "rgba(0,0,0,1)");
      ctx.fillStyle = g;
      ctx.fillRect(graphW - FADE_W, 0, FADE_W, h);
      ctx.restore();
    }

    // Nodes on top.
    ctx.textAlign = "center";
    ctx.textBaseline = "alphabetic";
    for (let d = start; d < end; d++) {
      const y = yOf(d);
      if (d < wipOff) {
        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.lineWidth = 2;
        ctx.strokeStyle = wipColor;
        ctx.beginPath();
        ctx.arc(laneX(wipLane), y, GEO.node - 1, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
        continue;
      }
      const r = rowAt(d);
      if (!r) continue;
      const { x, pinned } = dotX(r.lane, graphW);
      const c = col(r.color);
      const merge = r.parents.length > 1;
      if (pinned) {
        // The commit's lane is past the edge: keep its dot in view and point right.
        ctx.save();
        ctx.strokeStyle = c;
        ctx.lineWidth = 1.75;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        const ax = x + GEO.node + 3;
        ctx.beginPath();
        ctx.moveTo(ax, y - 3.5);
        ctx.lineTo(ax + 3.5, y);
        ctx.lineTo(ax, y + 3.5);
        ctx.stroke();
        ctx.restore();
      }
      if (isHeadRow(r)) {
        ctx.lineWidth = 2;
        ctx.strokeStyle = c;
        ctx.beginPath();
        ctx.arc(x, y, merge ? GEO.ringMerge : GEO.ring, 0, Math.PI * 2);
        ctx.stroke();
      }
      if (merge) {
        ctx.fillStyle = c;
        ctx.beginPath();
        ctx.arc(x, y, GEO.merge, 0, Math.PI * 2);
        ctx.fill();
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
      g.addColorStop(1, shade(c, 18));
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
    if (perfT0) perfMark("draw", performance.now() - perfT0, { rows: end - start, start });
  }, [start, end, graphW, clipped, palette, p.version, p.hasWip, p.headSha, p.headRow, wipOff, dpr, count, avatarVersion]); // eslint-disable-line react-hooks/exhaustive-deps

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
          <div className="c-spacer" style={{ width: refW + graphW }} />
          <div className="c-msg">
            <b>{t("작업 중")}</b> · {p.wipLabel}
          </div>
          <div className="c-auth" style={{ width: cols.author }} />
          <div className="c-date live" style={{ width: cols.date }}>
            {t("실시간")}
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
        onMenu={p.onRowMenu} row={p.get(d - wipOff)} sel={p.selected === d} alt={(d - wipOff) % 2 === 1} cols={cols} refW={refW} graphW={graphW} onSelect={p.onSelect} dateFormat={prefs.dateFormat} />,
    );
  }

  return (
    <div className={cx("graph", refShrinking && "ref-shrinking")} ref={rootRef}>
      <div className="ghead">
        <div className="ghead-ref" style={{ width: refW }}>
          {refW > 64 ? t("브랜치") : ""}
        </div>
        <div className="ghead-graph" style={{ width: graphW }}>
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
      <div className="grows" ref={scrollRef} tabIndex={0} role="grid" aria-label={t("커밋 그래프")} aria-rowcount={count} onKeyDown={onKey} onPointerDown={dragUi.onPointerDown} onScroll={(e) => setTop(e.currentTarget.scrollTop)}>
        <div className="grows-inner" style={{ height: virtH }}>
          {rows}
          <canvas ref={canvasRef} className="gcanvas" style={{ top: start * GEO.row + offset, left: refW }} aria-hidden="true" />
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

/** Kind icon for the count-only chip (a local branch gets the branch icon too). */
function CountIcon({ kind }: { kind: Chip["kind"] }) {
  const Icon = kind === "tag" ? Diamond : kind === "remote" ? Cloud : GitBranch;
  return <Icon size={kind === "tag" ? 10 : 12} strokeWidth={2.2} fill={kind === "tag" ? "currentColor" : "none"} />;
}

const Row = memo(function Row({
  d,
  row,
  sel,
  alt,
  cols,
  refW,
  graphW,
  onSelect,
  y,
  onMenu,
  dnd,
  movable,
  dragChips,
}: {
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
  refW: number;
  graphW: number;
  onSelect: (d: number) => void;
  y: number;
  onMenu?: GraphProps["onRowMenu"];
}) {
  if (!row) {
    return (
      <div className={cx("grow loading", alt && "alt")} style={{ top: y }}>
        <div className="c-spacer" style={{ width: refW + graphW }} />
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
      className={cx("grow", sel && "sel", !sel && alt && "alt", movable && "movable", dnd === "src" && "drag-src", dnd === "onto" && "drop-onto", dnd === "row" && "drop-row")}
      style={{ top: y }}
      data-d={d}
      onClick={() => onSelect(d)}
      onContextMenu={onMenu ? (e) => (onSelect(d), onMenu(e, d)) : undefined}
      role="row"
      aria-rowindex={d + 1}
      aria-selected={sel}
    >
      <div className="c-ref" style={{ width: refW }}>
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
      <div style={{ width: graphW, flex: "none" }} />
      <div className={cx("c-msg", merge && "merge")} data-tip={row.summary.length > 60 ? row.summary : undefined}>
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
