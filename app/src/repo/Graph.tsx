import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, Cloud, GitBranch, GitCommitHorizontal, Tag } from "lucide-react";
import { avatarColor, chipsOf, columnsFor, GRAPH_MAX_W, GRAPH_MIN_W, graphWidth, LANE_COUNT, laneIndex, lanesWidth, laneVar, laneX, ROW, type Chip, type Cols } from "../core/graph";
import { readJson, writeJson } from "../core/storage";
import { initials } from "../core/text";
import { absTime, relTime } from "../core/time";
import { t } from "../i18n";
import type { GraphRow } from "../protocol";
import { cx } from "../ui/util";

export { ROW };
const OVERSCAN = 10;
const BOTTOM_SPACE = 60; // room for the floating status bar

interface Palette {
  lanes: string[];
  paper: string;
  muted: string;
}

function readPalette(): Palette {
  const cs = getComputedStyle(document.documentElement);
  const v = (n: string) => cs.getPropertyValue(n).trim();
  return {
    lanes: Array.from({ length: LANE_COUNT }, (_, i) => v(`--l${i}`) || "#3b7dd8"),
    paper: v("--paper") || "#fff",
    muted: v("--text-muted") || "#888",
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
  selected: number | null;
  onSelect: (displayIndex: number) => void;
  scrollTo: { index: number; nonce: number } | null;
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

  const wipOff = p.hasWip ? 1 : 0;
  const count = p.total + wipOff;
  const cols = useMemo(() => columnsFor(width), [width]);
  const [userW, setUserW] = useState<number | null>(() => readJson<number | null>("strata.graphW", null));
  const graphW = userW ?? graphWidth(laneMax, cols.graphMax);
  const clipped = lanesWidth(laneMax) > graphW + 4;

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
      writeJson("strata.graphW", last);
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerup", up);
  };
  const resetWidth = () => {
    setUserW(null);
    writeJson("strata.graphW", null);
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

  const first = Math.floor(top / ROW);
  const start = Math.max(0, first - OVERSCAN);
  const end = Math.min(count, first + Math.ceil(height / ROW) + OVERSCAN);

  useEffect(() => {
    p.ensure(Math.max(0, start - wipOff - 40), Math.max(0, end - wipOff + 40));
  }, [start, end, wipOff, p.gen, p.ensure]); // eslint-disable-line react-hooks/exhaustive-deps

  // Keep the view steady when the WIP row appears/disappears above it.
  const prevWip = useRef(p.hasWip);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && prevWip.current !== p.hasWip && el.scrollTop > 0) el.scrollTop += p.hasWip ? ROW : -ROW;
    prevWip.current = p.hasWip;
  }, [p.hasWip]);

  // Graph column follows the widest row on screen: it grows at once and
  // shrinks only after scrolling has been idle for a moment (no jumping).
  const shrinkTimer = useRef<number | null>(null);
  useEffect(() => {
    const visEnd = Math.min(count, first + Math.ceil(height / ROW) + 1);
    let m = 1;
    for (let d = first; d < visEnd; d++) {
      const r = p.get(d - wipOff);
      if (!r) continue;
      m = Math.max(m, r.lane + 1);
      for (const s of r.down) m = Math.max(m, s.from + 1, s.to + 1);
    }
    if (shrinkTimer.current) clearTimeout(shrinkTimer.current);
    if (m > laneMax) setLaneMax(m);
    else if (m < laneMax) shrinkTimer.current = window.setTimeout(() => setLaneMax(m), 400);
  }, [first, height, count, p.version, wipOff]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => void (shrinkTimer.current && clearTimeout(shrinkTimer.current)), []);

  // Draw lanes for the rendered window.
  useLayoutEffect(() => {
    const cv = canvasRef.current;
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    const h = Math.max(1, (end - start) * ROW);
    cv.width = Math.round(graphW * dpr);
    cv.height = Math.round(h * dpr);
    cv.style.width = `${graphW}px`;
    cv.style.height = `${h}px`;
    const ctx = cv.getContext("2d")!;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, graphW, h);
    ctx.lineWidth = 2;
    ctx.lineCap = "round";
    const col = (c: number) => palette.lanes[laneIndex(c)];
    const yOf = (d: number) => (d - start) * ROW + ROW / 2;

    // WIP: dashed line from the WIP dot to the HEAD commit.
    let wipLane = 0;
    if (p.hasWip && p.headRow !== null) {
      const hr = p.get(p.headRow);
      if (hr) wipLane = hr.lane;
    }
    if (p.hasWip && start === 0 && p.headRow !== null) {
      const y0 = yOf(0);
      const y1 = yOf(p.headRow + 1);
      ctx.save();
      ctx.setLineDash([2, 4]);
      ctx.strokeStyle = palette.muted;
      ctx.globalAlpha = 0.8;
      ctx.beginPath();
      ctx.moveTo(laneX(wipLane), y0);
      ctx.lineTo(laneX(wipLane), y1);
      ctx.stroke();
      ctx.restore();
    } else if (p.hasWip && p.headRow !== null && start <= p.headRow + 1) {
      ctx.save();
      ctx.setLineDash([2, 4]);
      ctx.strokeStyle = palette.muted;
      ctx.beginPath();
      ctx.moveTo(laneX(wipLane), 0);
      ctx.lineTo(laneX(wipLane), yOf(p.headRow + 1));
      ctx.stroke();
      ctx.restore();
    }

    // Edges: each row's `down` spans to the next row; include the row above the window.
    for (let d = Math.max(wipOff, start - 1); d < end; d++) {
      const r = p.get(d - wipOff);
      if (!r) continue;
      const y = yOf(d);
      for (const s of r.down) {
        const x1 = laneX(s.from);
        const x2 = laneX(s.to);
        ctx.strokeStyle = col(s.color);
        ctx.beginPath();
        ctx.moveTo(x1, y);
        if (x1 === x2) ctx.lineTo(x2, y + ROW);
        else ctx.bezierCurveTo(x1, y + ROW * 0.55, x2, y + ROW * 0.45, x2, y + ROW);
        ctx.stroke();
      }
    }

    // Dots on top.
    for (let d = start; d < end; d++) {
      const y = yOf(d);
      if (d < wipOff) {
        ctx.save();
        ctx.setLineDash([2.5, 2.5]);
        ctx.fillStyle = palette.paper;
        ctx.strokeStyle = palette.muted;
        ctx.beginPath();
        ctx.arc(laneX(wipLane), y, 5.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
        ctx.restore();
        continue;
      }
      const r = p.get(d - wipOff);
      if (!r) continue;
      const x = laneX(r.lane);
      const c = col(r.color);
      const isHead = r.sha === p.headSha || r.refs.some((x) => x.kind === "head");
      if (isHead) {
        ctx.save();
        ctx.globalAlpha = 0.3;
        ctx.strokeStyle = c;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(x, y, 9.5, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
      const merge = r.parents.length > 1;
      ctx.beginPath();
      ctx.arc(x, y, merge && !isHead ? 4 : 5.5, 0, Math.PI * 2);
      ctx.fillStyle = isHead ? c : palette.paper;
      ctx.fill();
      ctx.strokeStyle = c;
      ctx.stroke();
    }
  }, [start, end, graphW, palette, p.version, p.hasWip, p.headSha, p.headRow, wipOff]); // eslint-disable-line react-hooks/exhaustive-deps

  // Scroll requests (jump to commit) put the row in the middle.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !p.scrollTo) return;
    const y = p.scrollTo.index * ROW;
    const visible = el.clientHeight - BOTTOM_SPACE;
    if (y < el.scrollTop || y + ROW > el.scrollTop + visible) el.scrollTop = Math.max(0, y - visible / 2 + ROW / 2);
  }, [p.scrollTo]);

  const keepVisible = useCallback((d: number) => {
    const el = scrollRef.current;
    if (!el) return;
    const y = d * ROW;
    const visible = el.clientHeight - BOTTOM_SPACE;
    if (y < el.scrollTop) el.scrollTop = y;
    else if (y + ROW > el.scrollTop + visible) el.scrollTop = y + ROW - visible;
  }, []);

  const onKey = (e: React.KeyboardEvent) => {
    if (!count || e.nativeEvent.isComposing) return;
    const page = Math.max(1, Math.floor((height - BOTTOM_SPACE) / ROW) - 1);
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

  const rows: React.ReactNode[] = [];
  for (let d = start; d < end; d++) {
    if (d < wipOff) {
      rows.push(
        <div key="wip" className={cx("grow wip", p.selected === d && "sel")} style={{ top: d * ROW }} onClick={() => p.onSelect(d)} role="row" aria-selected={p.selected === d}>
          <div style={{ width: cols.ref + graphW }} />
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
        row={p.get(d - wipOff)}
        sel={p.selected === d}
        alt={(d - wipOff) % 2 === 1}
        cols={cols}
        graphW={graphW}
        onSelect={p.onSelect}
      />,
    );
  }

  return (
    <div className="graph" ref={rootRef}>
      <div className="ghead">
        <div style={{ width: cols.ref, textAlign: "right", paddingRight: 10 }}>{t("브랜치")}</div>
        <div className="ghead-graph" style={{ width: graphW }}>
          {t("그래프")}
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
      <div
        className="grows"
        ref={scrollRef}
        tabIndex={0}
        role="grid"
        aria-label={t("커밋 그래프")}
        aria-rowcount={count}
        onKeyDown={onKey}
        onScroll={(e) => setTop(e.currentTarget.scrollTop)}
      >
        <div className="grows-inner" style={{ height: count * ROW + BOTTOM_SPACE }}>
          {rows}
          <canvas ref={canvasRef} className={cx("gcanvas", clipped && "clipped")} style={{ top: start * ROW, left: cols.ref }} aria-hidden="true" />
        </div>
        {p.total === 0 && !p.loading && <div className="graph-empty" style={{ top: wipOff * ROW }}>{p.empty}</div>}
      </div>
    </div>
  );
}

// ───────────── one row ─────────────

const CHIP_IC = { head: Check, local: GitBranch, remote: Cloud, tag: Tag } as const;

export function RefChip({ r, max }: { r: Chip; max?: number }) {
  const Icon = CHIP_IC[r.kind];
  const color = laneVar(r.color);
  return (
    <span className={cx("ref", r.kind === "head" && "head")} style={{ ["--c" as string]: color, maxWidth: max }}>
      <Icon size={11} strokeWidth={2.4} />
      <span className="ref-t">{r.name}</span>
      {r.synced && <Cloud size={11} strokeWidth={2.2} className="ref-sync" />}
    </span>
  );
}

const Row = memo(function Row({
  d,
  row,
  sel,
  alt,
  cols,
  graphW,
  onSelect,
}: {
  d: number;
  row: GraphRow | undefined;
  sel: boolean;
  alt: boolean;
  cols: Cols;
  graphW: number;
  onSelect: (d: number) => void;
}) {
  if (!row) {
    return (
      <div className={cx("grow loading", alt && "alt")} style={{ top: d * ROW }}>
        <div style={{ width: cols.ref + graphW }} />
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
  const merge = row.parents.length > 1;
  return (
    <div className={cx("grow", sel && "sel", !sel && alt && "alt")} style={{ top: d * ROW }} onClick={() => onSelect(d)} role="row" aria-selected={sel}>
      <div className="c-ref" style={{ width: cols.ref }}>
        {chips.length > 0 && <RefChip r={chips[0]} max={cols.ref - 18 - (more > 0 ? 34 : 0)} />}
        {more > 0 && (
          <span className="ref more" data-tip={chips.slice(1).map((c) => c.name).join(", ")}>
            +{more}
          </span>
        )}
      </div>
      <div style={{ width: graphW, flex: "none" }} />
      <div className={cx("c-msg", merge && "merge")} data-tip={row.summary.length > 60 ? row.summary : undefined}>
        {merge && <GitCommitHorizontal size={13} className="merge-ic" />}
        {row.summary}
      </div>
      <div className="c-auth" style={{ width: cols.author }} data-tip={row.email ? `${row.author} <${row.email}>` : row.author}>
        <span className="av" style={{ background: avatarColor(row.email || row.author) }}>
          {initials(row.author)}
        </span>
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
