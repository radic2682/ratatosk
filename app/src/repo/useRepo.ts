// Data for one open repo: refs, status, paged graph rows, live events,
// streaming operations and error reporting.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bridge, call, toRpcError } from "../bridge";
import type { GraphRow, Refs, RepoInfo, Request, RpcError, Status, UndoEntry } from "../protocol";
import { errorHint } from "../core/changes";
import { expandCompactPage } from "../core/graph";
import { isDemo } from "../demo";
import { pingMs, stallMs } from "../core/stall";
import { coalesce, type Coalescer } from "../core/coalesce";
import { perfMark } from "../core/perf";
import { t } from "../i18n";
import { noteAvatarAuthors } from "../ui/avatars";
import type { ErrorAction } from "../ui/primitives";

export const PAGE = 200;

export interface Toast {
  id: number;
  kind: "live" | "error" | "info";
  text: string;
  sub?: string;
  /** A button on the toast, e.g. 되돌리기 right after a commit. */
  action?: { label: string; run: () => void };
}

export interface ErrorState {
  title: string;
  hint: string;
  detail: string;
  /** Extra buttons, e.g. "강제 Push" after a rejected push. */
  actions?: ErrorAction[];
}

export interface RunOptions {
  /** Label for the progress toast of a streaming request. */
  label?: string;
  /** Return true when the error was handled (no dialog). */
  onError?: (err: RpcError) => boolean;
}

export interface Busy {
  label: string;
  line: string | null;
  /** Our own id for the request; cancel and progress use it. */
  clientId: string;
}

const STREAMING = new Set<Request["type"]>(["fetch", "pull", "push", "merge", "rebase", "rebaseInteractive", "clone", "pushTag", "deleteRemoteBranch", "submoduleUpdate", "worktreeAdd", "flowFinish"]);
const INDEX_ONLY = new Set<Request["type"]>(["stage", "unstage", "stageHunk", "stageLines", "discard", "discardHunk", "resolveConflict", "ignore", "writeFile"]);

/**
 * Wraps an async refresh so a burst of calls (our own refresh after a mutation plus the watcher's
 * events for the same change) collapses into one run after `delayMs`; calls during a run share
 * one trailing run (core/coalesce.ts).
 */
function useCoalesced(fn: () => Promise<void>, delayMs: number): () => Promise<void> {
  const fnRef = useRef(fn);
  fnRef.current = fn;
  const c = useRef<Coalescer | null>(null);
  c.current ??= coalesce(() => fnRef.current(), delayMs);
  useEffect(() => () => c.current?.cancel(), []);
  return c.current;
}

/** Batch windows: Status is cheap and should feel live; Refs can wait for a burst to end. */
export const STATUS_BATCH_MS = 40;
export const REFS_BATCH_MS = 80;

let clientSeq = 0;
const newClientId = () => `ui-${Date.now().toString(36)}-${++clientSeq}`;

/**
 * `readOnly`: a read-only view (nothing writes, so no undo history). A bare repository, read-only or
 * not, has no work tree: its status and undo history are never asked for.
 */
export function useRepo(sessionId: string, initial: RepoInfo, connected: boolean, onDisconnected: (detail: string) => void, readOnly = false) {
  const noTree = readOnly || !!initial.bare;
  const [info, setInfo] = useState(initial);
  const [refs, setRefs] = useState<Refs | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [version, setVersion] = useState(0);
  const [gen, setGen] = useState(0);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [flash, setFlash] = useState<{ paths: Set<string>; nonce: number }>({ paths: new Set(), nonce: 0 });
  const [busy, setBusy] = useState<Busy | null>(null);
  const [error, setError] = useState<ErrorState | null>(null);
  const [latency, setLatency] = useState<number | null>(null);
  const [watchMode, setWatchMode] = useState(initial.watchMode);
  const [headRow, setHeadRow] = useState<number | null>(null);

  const pages = useRef(new Map<number, { gen: number; rows: GraphRow[] }>());
  const pending = useRef(new Map<number, number>()); // page -> gen in flight
  const failures = useRef(new Map<number, number>()); // page -> failed attempts
  const genRef = useRef(0);
  const toastSeq = useRef(0);
  const lastLocal = useRef(0);
  const alive = useRef(true);
  const discRef = useRef(onDisconnected);
  discRef.current = onDisconnected;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const toast = useCallback((t: Omit<Toast, "id">, ms = 3200) => {
    const id = ++toastSeq.current;
    let dup = false;
    setToasts((ts) => {
      // The same error twice (a page that keeps failing while scrolling) shows once.
      dup = ts.some((x) => x.kind === t.kind && x.text === t.text && x.sub === t.sub);
      if (dup) return ts;
      return [...ts.filter((x) => x.kind !== t.kind || t.kind === "error"), { ...t, id }].slice(-3);
    });
    const hold = isDemo("main", "commit", "binary", "huge") && t.kind === "live";
    window.setTimeout(() => setToasts((ts) => ts.filter((x) => x.id !== id)), hold ? 600000 : ms);
  }, []);
  const dismissToast = useCallback((id: number) => setToasts((ts) => ts.filter((x) => x.id !== id)), []);

  const readError = useCallback(
    (what: string, e: unknown) => {
      const err = toRpcError(e);
      if (err.code === "disconnected") {
        discRef.current(err.message);
        return;
      }
      if (alive.current) toast({ kind: "error", text: what, sub: err.code === "internal" ? t("연결을 확인하세요") : undefined }, 6000);
    },
    [toast],
  );

  // ───────────── graph pages ─────────────

  /** Rows loaded so far (for author suggestions); newest first. */
  const loadedRows = useCallback(() => [...pages.current.entries()].sort((a, b) => a[0] - b[0]).flatMap(([, p]) => p.rows).slice(0, 3000), []);

  const get = useCallback((i: number) => {
    const pg = pages.current.get(Math.floor(i / PAGE));
    return pg?.rows[i % PAGE];
  }, []);

  const loadPage = useCallback(
    async (p: number) => {
      const g = genRef.current;
      if (pending.current.get(p) === g) return;
      pending.current.set(p, g);
      try {
        const t0 = performance.now();
        const res = await call(sessionId, { type: "log", offset: p * PAGE, limit: PAGE, compact: true }, "log");
        const t1 = performance.now();
        if (!alive.current || g !== genRef.current) return;
        // No laneColors: an older server sent full rows.
        const rows = res.laneColors ? expandCompactPage(res.laneColors, res.rows) : res.rows;
        perfMark("page", t1 - t0, { page: p, decodeMs: performance.now() - t1, rows: rows.length });
        pages.current.set(p, { gen: g, rows });
        noteAvatarAuthors(sessionId, rows); // which repository an author appears in (profile photos)
        setTotal(res.total);
        setVersion((v) => v + 1);
      } catch (e) {
        if (g !== genRef.current) return;
        readError(t("커밋 기록을 읽지 못했습니다"), e);
        // A dead connection won't answer a retry: the reconnect starts over.
        if (toRpcError(e).code === "disconnected") {
          pending.current.delete(p);
          failures.current.delete(p);
          return;
        }
        // Retry on our own with backoff; scrolling no longer floods requests.
        const n = (failures.current.get(p) ?? 0) + 1;
        failures.current.set(p, n);
        window.setTimeout(
          () => {
            if (!alive.current || g !== genRef.current) return;
            pending.current.delete(p);
            if (n > 4) {
              // Out of retries: the next scroll may try afresh.
              failures.current.delete(p);
              return;
            }
            void loadPageRef.current(p);
          },
          n <= 4 ? 1000 * 2 ** (n - 1) : 15000,
        );
        return;
      } finally {
        if (pending.current.get(p) === g && !failures.current.has(p)) pending.current.delete(p);
      }
      failures.current.delete(p);
    },
    [sessionId, readError],
  );
  const loadPageRef = useRef(loadPage);
  loadPageRef.current = loadPage;

  const ensure = useCallback(
    (start: number, end: number) => {
      const t = total ?? PAGE;
      const last = Math.max(0, Math.min(end, t) - 1);
      for (let p = Math.floor(start / PAGE); p <= Math.floor(last / PAGE); p++) {
        const pg = pages.current.get(p);
        if (!pg || pg.gen !== genRef.current) void loadPage(p);
      }
    },
    [total, loadPage],
  );

  const findRow = useCallback(
    async (sha: string): Promise<number | null> => {
      try {
        return (await call(sessionId, { type: "findCommit", sha }, "found")).row;
      } catch (e) {
        readError(t("커밋을 찾지 못했습니다"), e);
        return null;
      }
    },
    [sessionId, readError],
  );

  // ───────────── refresh ─────────────

  const refreshStatusNow = useCallback(async () => {
    if (noTree) return;
    try {
      const res = await call(sessionId, { type: "status" }, "status");
      if (alive.current) setStatus(res.status);
    } catch (e) {
      readError(t("변경 목록을 읽지 못했습니다"), e);
    }
  }, [sessionId, readError, noTree]);

  const refreshRefsNow = useCallback(async () => {
    try {
      const res = await call(sessionId, { type: "refs" }, "refs");
      if (!alive.current) return;
      setRefs(res.refs);
      // Refs.head is the branch name, or a sha when HEAD is detached.
      const head = res.refs.head;
      const onBranch = res.refs.local.find((b) => b.isHead);
      const detachedSha = head && /^[0-9a-f]{40}$/.test(head) ? head : null;
      const headSha = onBranch?.sha ?? detachedSha;
      const headBranch = onBranch?.name ?? (head && !detachedSha ? head : null);
      setInfo((i) => ({ ...i, headSha, headBranch }));
      setHeadRow(headSha ? await findRow(headSha) : null);
    } catch (e) {
      readError(t("브랜치 목록을 읽지 못했습니다"), e);
    }
  }, [sessionId, readError, findRow]);

  // One request in flight per kind plus at most one queued: answers arrive in order and a
  // burst of watcher events doesn't pile up `git status` runs on the server.
  const refreshStatus = useCoalesced(refreshStatusNow, STATUS_BATCH_MS);
  const refreshRefs = useCoalesced(refreshRefsNow, REFS_BATCH_MS);

  const reloadGraph = useCallback(
    (newTotal: number) => {
      genRef.current += 1;
      failures.current.clear();
      setGen(genRef.current);
      setTotal(newTotal);
      setInfo((i) => ({ ...i, commitCount: newTotal }));
      // Stale pages stay on screen until their replacement arrives.
      for (const [p, pg] of pages.current) if (p * PAGE >= newTotal) pages.current.delete(p);
      else pg.gen = -1;
      setVersion((v) => v + 1);
    },
    [],
  );

  useEffect(() => {
    void refreshRefs();
    void refreshStatus();
    void loadPage(0);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ───────────── live events ─────────────

  const pendingTotal = useRef<number | null>(null);
  const reloadTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (reloadTimer.current !== null) clearTimeout(reloadTimer.current);
      reloadTimer.current = null;
    },
    [],
  );

  useEffect(() => {
    return bridge.onRepoEvent(({ sessionId: sid, event }) => {
      if (sid !== sessionId) return;
      switch (event.type) {
        case "workTreeChanged": {
          void refreshStatus();
          const quiet = Date.now() - lastLocal.current < 1200;
          if (event.paths.length && !quiet) {
            const name = event.paths[0].split("/").pop()!;
            toast({
              kind: "live",
              text: event.paths.length > 1 ? t("서버에서 바뀜 · {name} 외 {n}개", { name, n: event.paths.length - 1 }) : t("서버에서 바뀜 · {name}", { name }),
              sub: t("방금"),
            });
          }
          if (event.paths.length) setFlash((f) => ({ paths: new Set(event.paths), nonce: f.nonce + 1 }));
          break;
        }
        case "indexChanged":
          void refreshStatus();
          break;
        case "refsChanged":
          // A rebase or fetch can send several in a row: rebuild the graph once, with the last total.
          pendingTotal.current = event.total;
          if (reloadTimer.current === null)
            reloadTimer.current = window.setTimeout(() => {
              reloadTimer.current = null;
              if (alive.current && pendingTotal.current !== null) reloadGraph(pendingTotal.current);
              pendingTotal.current = null;
            }, REFS_BATCH_MS);
          void refreshRefs();
          void refreshStatus();
          break;
        case "watchDegraded":
          setWatchMode("poll");
          toast({ kind: "info", text: t("파일 감시를 주기 확인으로 바꿨습니다"), sub: event.reason }, 6000);
          break;
      }
    });
  }, [sessionId, refreshStatus, refreshRefs, reloadGraph, toast]);

  useEffect(() => {
    // Only lines of the busy request itself: the quiet auto-fetch has no client id and must not
    // overwrite a push or pull's line.
    return bridge.onProgress(({ sessionId: sid, clientId, line }) => {
      if (sid !== sessionId) return;
      setBusy((b) => (b && clientId === b.clientId && b.line !== line ? { ...b, line } : b));
    });
  }, [sessionId]);

  // Round-trip time for the status bar. A ping that stays unanswered past stallMs() marks the
  // server as not responding (a stopped `ratatosk serve`, a frozen network); the next reply clears
  // it, and ssh's own keepalive turns a dead link into the disconnected state.
  const [stalled, setStalled] = useState(false);
  useEffect(() => {
    if (!connected) {
      setStalled(false);
      return;
    }
    let stop = false;
    let inflight = false;
    const ping = async () => {
      if (inflight) return;
      inflight = true;
      const t0 = performance.now();
      const timer = window.setTimeout(() => !stop && setStalled(true), stallMs());
      try {
        await call(sessionId, { type: "ping" }, "pong");
        if (!stop) setLatency(Math.round(performance.now() - t0));
      } catch {
        /* shown by connection state */
      } finally {
        clearTimeout(timer);
        inflight = false;
        if (!stop) setStalled(false);
      }
    };
    void ping();
    const id = window.setInterval(ping, pingMs());
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, [sessionId, connected]);

  // ───────────── undo history ─────────────

  const [undo, setUndo] = useState<{ undo: UndoEntry | null; redo: UndoEntry | null }>({ undo: null, redo: null });
  const refreshUndo = useCallback(async () => {
    if (noTree) return;
    try {
      const r = await call(sessionId, { type: "undoInfo" }, "undo");
      if (alive.current) setUndo({ undo: r.undo, redo: r.redo });
    } catch {
      /* an older server has no undo history: the buttons stay off */
    }
  }, [sessionId, noTree]);
  // Ask again after every refs change (mutations, RefsChanged) and on (re)connect.
  useEffect(() => {
    if (connected) void refreshUndo();
  }, [refs, connected, refreshUndo]);

  // ───────────── mutations ─────────────

  /** Runs a mutation; errors open a dialog titled `failTitle` with git stderr under 자세히. Returns success. */
  const run = useCallback(
    async (req: Request, failTitle: string, opts: RunOptions | string = {}): Promise<boolean> => {
      const o: RunOptions = typeof opts === "string" ? { label: opts } : opts;
      const streaming = STREAMING.has(req.type);
      const clientId = newClientId();
      if (streaming) setBusy({ label: o.label ?? req.type, line: null, clientId });
      lastLocal.current = Date.now();
      try {
        await call(sessionId, req, "done", clientId);
        lastLocal.current = Date.now();
        return true;
      } catch (e) {
        const err: RpcError = toRpcError(e);
        if (err.code === "disconnected") {
          discRef.current(err.message);
          return false;
        }
        if (alive.current && o.onError?.(err)) return false;
        if (alive.current && err.code !== "cancelled") setError({ title: failTitle, hint: errorHint(err.code, err.message), detail: err.message });
        if (alive.current && err.code === "cancelled") toast({ kind: "info", text: t("취소했습니다.") });
        return false;
      } finally {
        if (streaming && alive.current) setBusy(null);
        // The server also pushes events; refreshing here keeps us right if one is missed.
        if (alive.current) {
          void refreshStatus();
          if (!INDEX_ONLY.has(req.type)) void refreshRefs();
          void refreshUndo();
        }
      }
    },
    [sessionId, refreshStatus, refreshRefs, refreshUndo, toast],
  );

  const cancelBusy = useCallback(() => {
    if (busy) void bridge.cancel(sessionId, busy.clientId);
  }, [busy, sessionId]);

  // One object per change, so memoized children that take `api` aren't re-rendered by every state update here.
  return useMemo(
    () => ({
      loadedRows,
      info,
      refs,
      status,
      total,
      version,
      gen,
      get,
      ensure,
      findRow,
      headRow,
      toasts,
      toast,
      dismissToast,
      flash,
      busy,
      cancelBusy,
      error,
      setError,
      latency,
      stalled,
      watchMode,
      run,
      undo,
      refreshUndo,
      refreshStatus,
      refreshRefs,
      readError,
    }),
    [loadedRows, info, refs, status, total, version, gen, get, ensure, findRow, headRow, toasts, toast, dismissToast, flash, busy, cancelBusy, error, setError, latency, stalled, watchMode, run, undo, refreshUndo, refreshStatus, refreshRefs, readError],
  );
}

export type RepoApi = ReturnType<typeof useRepo>;
