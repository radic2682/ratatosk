// Data for one open repo: refs, status, paged graph rows, live events,
// streaming operations and error reporting.
import { useCallback, useEffect, useRef, useState } from "react";
import { bridge, call, toRpcError } from "../bridge";
import type { GraphRow, Refs, RepoInfo, Request, RpcError, Status } from "../protocol";
import { errorHint } from "../core/changes";
import { isDemo } from "../demo";
import { t } from "../i18n";

export const PAGE = 200;

export interface Toast {
  id: number;
  kind: "live" | "error" | "info";
  text: string;
  sub?: string;
}

export interface Busy {
  label: string;
  line: string | null;
  /** Our own id for the request; cancel and progress use it. */
  clientId: string;
}

const STREAMING = new Set<Request["type"]>(["fetch", "pull", "push", "merge"]);

let clientSeq = 0;
const newClientId = () => `ui-${Date.now().toString(36)}-${++clientSeq}`;

export function useRepo(sessionId: string, initial: RepoInfo, connected: boolean, onDisconnected: (detail: string) => void) {
  const [info, setInfo] = useState(initial);
  const [refs, setRefs] = useState<Refs | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [version, setVersion] = useState(0);
  const [gen, setGen] = useState(0);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [flash, setFlash] = useState<{ paths: Set<string>; nonce: number }>({ paths: new Set(), nonce: 0 });
  const [busy, setBusy] = useState<Busy | null>(null);
  const [error, setError] = useState<{ title: string; hint: string; detail: string } | null>(null);
  const [latency, setLatency] = useState<number | null>(null);
  const [watchMode, setWatchMode] = useState(initial.watchMode);
  const [headRow, setHeadRow] = useState<number | null>(null);

  const pages = useRef(new Map<number, { gen: number; rows: GraphRow[] }>());
  const pending = useRef(new Map<number, number>()); // page -> gen in flight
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
    setToasts((ts) => [...ts.filter((x) => x.kind !== t.kind || t.kind === "error"), { ...t, id }].slice(-3));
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
        const res = await call(sessionId, { type: "log", offset: p * PAGE, limit: PAGE }, "log");
        if (!alive.current || g !== genRef.current) return;
        pages.current.set(p, { gen: g, rows: res.rows });
        setTotal(res.total);
        setVersion((v) => v + 1);
      } catch (e) {
        if (g === genRef.current) readError(t("커밋 기록을 읽지 못했습니다"), e);
      } finally {
        if (pending.current.get(p) === g) pending.current.delete(p);
      }
    },
    [sessionId, readError],
  );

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

  const refreshStatus = useCallback(async () => {
    try {
      const res = await call(sessionId, { type: "status" }, "status");
      if (alive.current) setStatus(res.status);
    } catch (e) {
      readError(t("변경 목록을 읽지 못했습니다"), e);
    }
  }, [sessionId, readError]);

  const refreshRefs = useCallback(async () => {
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

  const reloadGraph = useCallback(
    (newTotal: number) => {
      genRef.current += 1;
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
          reloadGraph(event.total);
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
    return bridge.onProgress(({ sessionId: sid, clientId, line }) => {
      if (sid !== sessionId) return;
      setBusy((b) => (b && (!clientId || clientId === b.clientId) ? { ...b, line } : b));
    });
  }, [sessionId]);

  // Round-trip time for the status bar.
  useEffect(() => {
    if (!connected) return;
    let stop = false;
    const ping = async () => {
      const t0 = performance.now();
      try {
        await call(sessionId, { type: "ping" }, "pong");
        if (!stop) setLatency(Math.round(performance.now() - t0));
      } catch {
        /* shown by connection state */
      }
    };
    void ping();
    const id = window.setInterval(ping, 15000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, [sessionId, connected]);

  // ───────────── mutations ─────────────

  /** Runs a mutation; errors open a dialog titled `failTitle` with git stderr under 자세히. Returns success. */
  const run = useCallback(
    async (req: Request, failTitle: string, label?: string): Promise<boolean> => {
      const streaming = STREAMING.has(req.type);
      const clientId = newClientId();
      if (streaming) setBusy({ label: label ?? req.type, line: null, clientId });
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
        if (alive.current && err.code !== "cancelled") setError({ title: failTitle, hint: errorHint(err.code, err.message), detail: err.message });
        if (alive.current && err.code === "cancelled") toast({ kind: "info", text: t("취소했습니다.") });
        return false;
      } finally {
        if (streaming && alive.current) setBusy(null);
        // The server also pushes events; refreshing here keeps us right if one is missed.
        if (alive.current) {
          void refreshStatus();
          if (!["stage", "unstage", "stageHunk", "discard"].includes(req.type)) void refreshRefs();
        }
      }
    },
    [sessionId, refreshStatus, refreshRefs, toast],
  );

  const cancelBusy = useCallback(() => {
    if (busy) void bridge.cancel(sessionId, busy.clientId);
  }, [busy, sessionId]);

  return {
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
    watchMode,
    run,
    refreshStatus,
    readError,
  };
}

export type RepoApi = ReturnType<typeof useRepo>;
