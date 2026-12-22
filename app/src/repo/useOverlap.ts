// Runs the early conflict check for one repo tab: Compare `R...HEAD` (what the current branch
// changed since its merge base with R) and `HEAD...R` (what R changed since then) for up to
// MAX_BRANCHES recently updated remote branches, PARALLEL at a time. Runs once after the repo
// opens, after each Fetch and on demand; results per (HEAD, branch tip) pair are cached, so
// edits in the work tree only redo the cheap intersection. Server requests only, no network.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { call } from "../bridge";
import type { GraphRow, Refs, Status } from "../protocol";
import { candidates, overlaps, ownPaths, PARALLEL, tipAuthor, type BranchFiles, type Candidate, type Touch } from "./overlap";

export interface OverlapState {
  files: Map<string, Touch[]>;
  /** Branches compared in the last run. */
  compared: number;
  /** Remote branches that exist (to say "of N"). */
  total: number;
  running: boolean;
  /** When the last run finished (ms). */
  at: number | null;
  /** Some branches couldn't be compared. */
  failed: number;
}

export function useOverlap({
  sessionId,
  refs,
  status,
  headSha,
  upstream,
  loadedRows,
  enabled,
}: {
  sessionId: string;
  refs: Refs | null;
  status: Status | null;
  headSha: string | null;
  upstream: string | null;
  loadedRows: () => GraphRow[];
  enabled: boolean;
}) {
  const cache = useRef(new Map<string, { theirs: string[]; mine: string[] }>());
  const authors = useRef(new Map<string, string | null>());
  const [branches, setBranches] = useState<(BranchFiles & { sha: string })[]>([]);
  const [meta, setMeta] = useState({ compared: 0, total: 0, running: false, at: null as number | null, failed: 0 });
  const runSeq = useRef(0);
  const ctx = useRef({ sessionId, refs, headSha, upstream, loadedRows, enabled });
  ctx.current = { sessionId, refs, headSha, upstream, loadedRows, enabled };

  const refresh = useCallback(async () => {
    const c = ctx.current;
    if (!c.enabled || !c.refs || !c.headSha) return;
    const seq = ++runSeq.current;
    const rows = c.loadedRows();
    const list: Candidate[] = candidates(c.refs, c.upstream, c.headSha, rows);
    const total = c.refs.remotes.reduce((n, r) => n + r.branches.filter((b) => !b.name.endsWith("/HEAD")).length, 0);
    setMeta((m) => ({ ...m, running: true }));
    const head = c.headSha;
    const out: (BranchFiles & { sha: string })[] = [];
    let failed = 0;
    let next = 0;
    const one = async (b: Candidate) => {
      const key = `${head}:${b.sha}`;
      let hit = cache.current.get(key);
      if (!hit) {
        try {
          const theirs = (await call(c.sessionId, { type: "compare", from: `${head}...${b.sha}`, to: null }, "compare")).files;
          // Already merged (or nothing new there): no need to look at our side.
          const mine = theirs.length ? (await call(c.sessionId, { type: "compare", from: `${b.sha}...${head}`, to: null }, "compare")).files : [];
          hit = { theirs: theirs.flatMap((f) => (f.oldPath ? [f.path, f.oldPath] : [f.path])), mine: mine.flatMap((f) => (f.oldPath ? [f.path, f.oldPath] : [f.path])) };
          cache.current.set(key, hit);
        } catch {
          failed++;
          return;
        }
      }
      if (!authors.current.has(b.sha)) authors.current.set(b.sha, tipAuthor(rows, b.sha));
      out.push({ branch: b.name, sha: b.sha, author: authors.current.get(b.sha) ?? null, theirs: hit.theirs, mine: hit.mine });
    };
    const worker = async () => {
      while (next < list.length && seq === runSeq.current) await one(list[next++]);
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL, list.length) }, worker));
    if (seq !== runSeq.current) return;
    // Authors of overlapping tips that weren't in the loaded rows (a few commitDetail reads).
    const touching = out.filter((b) => b.theirs.length && !b.author);
    for (const b of touching.slice(0, 10)) {
      if (authors.current.get(b.sha)) continue;
      try {
        const d = await call(c.sessionId, { type: "commitDetail", sha: b.sha }, "commitDetail");
        authors.current.set(b.sha, d.detail.author);
        b.author = d.detail.author;
      } catch {
        /* no author: the branch name alone */
      }
    }
    if (seq !== runSeq.current) return;
    out.sort((a, b) => list.findIndex((x) => x.name === a.branch) - list.findIndex((x) => x.name === b.branch));
    setBranches(out);
    setMeta({ compared: out.length, total, running: false, at: Date.now(), failed });
  }, []);

  // A run right after new refs were set: the effect waits for the render that carries them.
  const [asked, setAsked] = useState(0);
  const refreshSoon = useCallback(() => setAsked((n) => n + 1), []);
  useEffect(() => {
    if (asked) void refresh();
  }, [asked, refresh]);

  // Once after the repo opens (when refs and HEAD are known).
  // (The timer outlives later refs updates; only unmounting cancels it.)
  const started = useRef(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (started.current || !enabled || !refs || !headSha) return;
    started.current = true;
    timer.current = window.setTimeout(() => void refresh(), 1200);
  }, [enabled, refs, headSha, refresh]);
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      runSeq.current++;
    },
    [],
  );

  // A new HEAD invalidates nothing in the cache (keys carry it) but needs a new run.
  const lastHead = useRef(headSha);
  useEffect(() => {
    if (!started.current || lastHead.current === headSha) return;
    lastHead.current = headSha;
    void refresh();
  }, [headSha, refresh]);

  const own = useMemo(() => ownPaths(status), [status]);
  const files = useMemo(() => overlaps(own, branches), [own, branches]);
  const state: OverlapState = { files, compared: meta.compared, total: meta.total, running: meta.running, at: meta.at, failed: meta.failed };
  return { state, refresh, refreshSoon };
}
