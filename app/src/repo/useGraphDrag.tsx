// Drag and drop in the graph: drag a branch chip onto another chip or a commit (Merge, Rebase,
// Reset, new branch), drag a commit within the current branch's unpushed run to reorder it,
// or onto another one there to squash/fixup. What a drop means lives in core/dnd (tested);
// this hook tracks the pointer, hit-tests rows and chips, auto-scrolls near the edges and
// renders the ghost, the insertion line position and the refusal bubble.
import { useCallback, useEffect, useRef, useState } from "react";
import { GitCommitHorizontal } from "lucide-react";
import { chipDrops, inRange, insertIndex, lineSlot, zoneAt, type ChipTarget, type MoveRange } from "../core/dnd";
import type { Chip } from "../core/graph";
import type { GraphRow } from "../protocol";
import { cx } from "../ui/util";

export interface GraphDnd {
  /** Movable commits, in display rows. */
  range: MoveRange | null;
  headBranch: string | null;
  /** Why display row `d` can't be dragged to reorder; null when it can. */
  refuse: (d: number) => string | null;
  onChipDrop: (source: { name: string; sha: string }, target: ChipTarget, at: { x: number; y: number }) => void;
  /** Range indices, newest first. */
  onMove: (from: number, to: number) => void;
  onMeld: (from: number, into: number, at: { x: number; y: number }) => void;
}

type Source = { kind: "commit"; d: number; row: GraphRow } | { kind: "branch"; d: number; name: string; sha: string; chip: Chip };
type Target = { kind: "line"; d: number; to: number } | { kind: "onto"; d: number } | { kind: "chip"; d: number; name: string; remote: boolean } | { kind: "row"; d: number } | null;

interface DragState {
  src: Source;
  x: number;
  y: number;
  x0: number;
  y0: number;
  target: Target;
  /** Set when the commit can't be reordered: a bubble says why, no ghost. */
  refuse: string | null;
  phase: "drag" | "return" | "drop";
}

/** Per-row look while dragging. */
export type RowDnd = "src" | "onto" | "chip" | "row" | undefined;

const THRESHOLD = 5;
const EDGE = 36;
const MAX_SPEED = 16;
const SETTLE_MS = 160;

export function useGraphDrag(opts: {
  scrollRef: React.RefObject<HTMLDivElement | null>;
  dnd: GraphDnd | undefined;
  rowAt: (d: number) => GraphRow | undefined;
  chipOf: (d: number) => Chip | undefined;
  rowH: number;
  renderChip: (c: Chip) => React.ReactNode;
}) {
  const [drag, setDrag] = useState<DragState | null>(null);
  const live = useRef<DragState | null>(null);
  const o = useRef(opts);
  o.current = opts;

  const set = (s: DragState | null) => {
    live.current = s;
    setDrag(s);
  };

  const hit = useCallback((src: Source, x: number, y: number): Target => {
    const { dnd, rowAt, rowH } = o.current;
    if (!dnd) return null;
    const el = document.elementFromPoint(x, y) as HTMLElement | null;
    const rowEl = el?.closest<HTMLElement>(".grow[data-d]");
    if (!rowEl || !o.current.scrollRef.current?.contains(rowEl)) return null;
    const d = Number(rowEl.dataset.d);
    const row = rowAt(d);
    if (!row) return null;
    if (src.kind === "commit") {
      const range = dnd.range;
      if (!range || !inRange(range, src.d) || !inRange(range, d) || d === src.d) {
        // Over itself: keep the gaps right above and below it as "no change" (no line).
        return null;
      }
      const zone = zoneAt(y - rowEl.getBoundingClientRect().top, rowH);
      if (zone === "onto") return { kind: "onto", d };
      const i = d - range.start;
      const to = insertIndex(src.d - range.start, i, zone);
      return to === null ? null : { kind: "line", d: range.start + lineSlot(i, zone), to };
    }
    const chipEl = el?.closest<HTMLElement>(".ref[data-ref]");
    if (chipEl && chipEl.dataset.kind !== "tag") {
      const name = chipEl.dataset.ref!;
      const remote = chipEl.dataset.kind === "remote";
      return chipDrops(src.name, src.sha, dnd.headBranch, { branch: { name, remote }, sha: row.sha }).length ? { kind: "chip", d, name, remote } : null;
    }
    return d === src.d ? null : { kind: "row", d };
  }, []);

  // Pointer down on a row or a branch chip arms a drag; it starts after a few pixels.
  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      const { dnd, rowAt, chipOf } = o.current;
      if (!dnd || e.button !== 0 || live.current) return;
      const el = e.target as HTMLElement;
      const rowEl = el.closest<HTMLElement>(".grow[data-d]");
      if (!rowEl) return;
      const d = Number(rowEl.dataset.d);
      const row = rowAt(d);
      // The work-in-progress row has no commit, but dragging it still explains why it can't move.
      if (!row && !rowEl.classList.contains("wip")) return;
      const chipEl = el.closest<HTMLElement>(".ref[data-drag]");
      const chip = chipEl ? chipOf(d) : undefined;
      const src: Source =
        chip && chipEl && row ? { kind: "branch", d, name: chipEl.dataset.ref!, sha: row.sha, chip } : { kind: "commit", d, row: row as GraphRow };
      const x0 = e.clientX;
      const y0 = e.clientY;
      let started = false;

      let raf = 0;
      const scrollLoop = () => {
        const s = live.current;
        const sc = o.current.scrollRef.current;
        if (!s || s.phase !== "drag" || s.refuse || !sc) return;
        const r = sc.getBoundingClientRect();
        const v = s.y < r.top + EDGE ? -(r.top + EDGE - s.y) : s.y > r.bottom - EDGE ? s.y - (r.bottom - EDGE) : 0;
        if (v) {
          const before = sc.scrollTop;
          sc.scrollTop += Math.max(-MAX_SPEED, Math.min(MAX_SPEED, Math.round((v / EDGE) * MAX_SPEED)));
          if (sc.scrollTop !== before) set({ ...s, target: hit(s.src, s.x, s.y) });
        }
        raf = requestAnimationFrame(scrollLoop);
      };

      const move = (ev: PointerEvent) => {
        if (!started) {
          if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < THRESHOLD) return;
          started = true;
          document.body.classList.add("graph-dragging");
          const refuse = src.kind === "commit" ? o.current.dnd!.refuse(d) : null;
          set({ src, x: ev.clientX, y: ev.clientY, x0, y0, target: null, refuse, phase: "drag" });
          if (refuse) document.body.classList.add("graph-refuse");
          raf = requestAnimationFrame(scrollLoop);
          return;
        }
        const s = live.current;
        if (!s || s.phase !== "drag") return;
        set({ ...s, x: ev.clientX, y: ev.clientY, target: s.refuse ? null : hit(s.src, ev.clientX, ev.clientY) });
      };

      const finish = (drop: boolean) => {
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        window.removeEventListener("pointercancel", cancel);
        window.removeEventListener("keydown", key, true);
        cancelAnimationFrame(raf);
        document.body.classList.remove("graph-dragging", "graph-refuse");
        const s = live.current;
        if (!started || !s) return;
        // A drag isn't a click: swallow the click that follows the pointerup.
        const swallow = (ce: MouseEvent) => {
          ce.stopPropagation();
          ce.preventDefault();
        };
        window.addEventListener("click", swallow, true);
        setTimeout(() => window.removeEventListener("click", swallow, true), 0);
        const t = drop && !s.refuse ? s.target : null;
        if (!t) {
          // Nothing to do: the ghost glides back to where it came from.
          set(s.refuse ? null : { ...s, phase: "return", target: null });
          if (!s.refuse) setTimeout(() => live.current?.phase === "return" && set(null), SETTLE_MS);
          return;
        }
        set({ ...s, phase: "drop" });
        setTimeout(() => live.current?.phase === "drop" && set(null), 120);
        const dnd = o.current.dnd!;
        const at = { x: s.x, y: s.y };
        if (s.src.kind === "commit") {
          const range = dnd.range!;
          if (t.kind === "line") dnd.onMove(s.src.d - range.start, t.to);
          else if (t.kind === "onto") dnd.onMeld(s.src.d - range.start, t.d - range.start, at);
        } else {
          const row = o.current.rowAt(t.d);
          if (!row) return;
          if (t.kind === "chip") dnd.onChipDrop({ name: s.src.name, sha: s.src.sha }, { branch: { name: t.name, remote: t.remote }, sha: row.sha }, at);
          else if (t.kind === "row") dnd.onChipDrop({ name: s.src.name, sha: s.src.sha }, { branch: null, sha: row.sha }, at);
        }
      };
      const up = () => finish(true);
      const cancel = () => finish(false);
      const key = (ke: KeyboardEvent) => {
        if (ke.key !== "Escape" || !started) return;
        ke.preventDefault();
        ke.stopPropagation();
        finish(false);
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
      window.addEventListener("pointercancel", cancel);
      window.addEventListener("keydown", key, true);
    },
    [hit],
  );

  useEffect(() => () => document.body.classList.remove("graph-dragging", "graph-refuse"), []);

  const rowDnd = (d: number): RowDnd => {
    if (!drag || drag.phase === "return" || drag.refuse) return undefined;
    const t = drag.target;
    if (t && t.d === d && drag.phase === "drag") {
      if (t.kind === "onto") return "onto";
      if (t.kind === "chip") return "chip";
      if (t.kind === "row") return "row";
    }
    return drag.src.d === d ? "src" : undefined;
  };

  /** Display row whose top edge carries the insertion line (null: none). */
  const lineD = drag && drag.phase === "drag" && drag.target?.kind === "line" ? drag.target.d : null;

  let overlay: React.ReactNode = null;
  if (drag?.refuse) {
    overlay = (
      <div className="tooltip drag-refuse" role="status" style={{ left: drag.x + 14, top: drag.y + 18 }}>
        {drag.refuse}
      </div>
    );
  } else if (drag) {
    const at = drag.phase === "return" ? { x: drag.x0, y: drag.y0 } : { x: drag.x, y: drag.y };
    overlay = (
      <div className={cx("drag-ghost", drag.src.kind === "branch" && "chip", drag.phase !== "drag" && drag.phase)} style={{ transform: `translate3d(${at.x + 12}px, ${at.y + 10}px, 0)` }} aria-hidden="true">
        {drag.src.kind === "commit" ? (
          <>
            <GitCommitHorizontal size={13} />
            <span className="drag-ghost-t">{drag.src.row.summary}</span>
            <span className="drag-ghost-sha mono">{drag.src.row.short}</span>
          </>
        ) : (
          opts.renderChip(drag.src.chip)
        )}
      </div>
    );
  }

  return { drag, onPointerDown, rowDnd, lineD, overlay };
}
