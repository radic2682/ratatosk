import { lazy, memo, Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useScrollFade } from "../ui/useScrollFade";

const MergeEditor = lazy(() => import("./MergeEditor").then((m) => ({ default: m.MergeEditor })));
import { Check, CircleCheck, Copy, EyeOff, FileClock, GitBranch, GitMerge, History, Lock, LockOpen, Minus, Plus, Settings2, Trash2, TriangleAlert, Undo2, UserPlus, Users, X } from "lucide-react";
import { call, toRpcError } from "../bridge";
import type { FileChange, FileDiff, Hunk, LfsLockInfo, Request, RpcError } from "../protocol";
import { changedCount } from "../core/changes";
import { hasConflictMarkers } from "../core/conflict";
import { ignoreOptions, parseTemplate, recentAuthors, splitMessage, withCoAuthors, type Person } from "../core/commit";
import { getPrefs } from "../core/prefs";
import { coversHunk } from "../core/lines";
import { readDraft, readJson, writeDraft, writeJson } from "../core/storage";
import { Select } from "../ui/Select";
import { splitPath } from "../core/text";
import { isDemo } from "../demo";
import { t } from "../i18n";
import { useMenu, type MenuItem } from "../ui/Menu";
import { Button, Checkbox, ConfirmDialog, IconButton, Spinner } from "../ui/primitives";
import { cx } from "../ui/util";
import { DiffHost, DiffOverlay, type HunkAction } from "./DiffView";
import { FileRow } from "./FileRow";
import type { RepoApi } from "./useRepo";
import { AiMessageButton } from "../ai/AiMessageButton";
import { OverlapTag } from "./OverlapChip";
import type { Touch } from "./overlap";

type RowApi = {
  select: (path: string, staged: boolean, via: "pointer" | "key" | "arrow") => void;
  stage: (paths: string[]) => void;
  stageResolved: (path: string) => void;
  unstage: (paths: string[]) => void;
  menu: (e: React.MouseEvent, f: FileChange, isStaged: boolean) => void;
  merge: (path: string) => void;
  resolve: (path: string, side: "ours" | "theirs") => void;
  discard: (paths: string[]) => void;
};

/** One row of the change lists. Memoized: a status refresh re-renders only the rows whose data changed. */
const ChangeRow = memo(function ChangeRow({
  f,
  isStaged,
  selected,
  flashing,
  flashKey,
  busy,
  offline,
  agentless,
  touches,
  rowApi,
}: {
  f: FileChange;
  isStaged: boolean;
  selected: boolean;
  flashing: boolean;
  flashKey: number;
  busy: boolean;
  offline: boolean;
  agentless: boolean;
  touches: Touch[] | undefined;
  rowApi: React.RefObject<RowApi>;
}) {
  const api = {
    stage: (p: string[]) => rowApi.current.stage(p),
    stageResolved: (p: string) => rowApi.current.stageResolved(p),
    unstage: (p: string[]) => rowApi.current.unstage(p),
    merge: (p: string) => rowApi.current.merge(p),
    resolve: (p: string, s: "ours" | "theirs") => rowApi.current.resolve(p, s),
    discard: (p: string[]) => rowApi.current.discard(p),
  };
  const conflict = f.kind === "conflicted";
  const canMerge = conflict && f.added !== null && !agentless;
  return (
    <FileRow
      f={f}
      selected={selected}
      flash={flashing}
      flashKey={flashKey}
      onClick={(via) => rowApi.current.select(f.path, isStaged, via)}
      onDoubleClick={() => {
        if (isStaged) api.unstage([f.path]);
        // A conflicted file still holds the markers: never staged by a double-click.
        else if (!conflict) api.stage([f.path]);
        else if (canMerge && !busy && !offline) api.merge(f.path);
      }}
      onContextMenu={(e) => rowApi.current.menu(e, f, isStaged)}
      marker={touches ? <OverlapTag touches={touches} /> : undefined}
      actions={
        busy ? (
          <span className="f-busy">
            <Spinner size={13} />
          </span>
        ) : isStaged ? (
          <IconButton tip={t("빼기")} className="sm" disabled={offline} onClick={() => api.unstage([f.path])}>
            <Minus size={14} />
          </IconButton>
        ) : conflict ? (
          <>
            <button type="button" className="mini-btn" disabled={offline} onClick={() => api.resolve(f.path, "ours")} data-tip={t("우리 쪽 내용으로 해결하고 스테이징")}>
              {t("우리 것")}
            </button>
            <button type="button" className="mini-btn" disabled={offline} onClick={() => api.resolve(f.path, "theirs")} data-tip={t("상대 쪽 내용으로 해결하고 스테이징")}>
              {t("상대 것")}
            </button>
            <IconButton tip={t("해결한 것으로 스테이징")} className="sm" disabled={offline} onClick={() => api.stageResolved(f.path)}>
              <Check size={14} />
            </IconButton>
          </>
        ) : (
          <>
            <IconButton tip={t("변경 버리기")} className="sm danger" disabled={offline} onClick={() => api.discard([f.path])}>
              <Trash2 size={14} />
            </IconButton>
            <IconButton tip={t("스테이징")} className="sm" disabled={offline} onClick={() => api.stage([f.path])}>
              <Plus size={14} />
            </IconButton>
          </>
        )
      }
      pinned={
        canMerge ? (
          <button type="button" className="mini-btn" disabled={offline || busy} onClick={() => api.merge(f.path)}>
            {t("병합 편집기")}
          </button>
        ) : undefined
      }
    />
  );
});

type Sel = { path: string; staged: boolean } | null;

function demoSel(unstaged: FileChange[]): Sel {
  if (isDemo("binary")) return { path: "assets/logo.png", staged: false };
  if (isDemo("huge")) return { path: "data/fixtures/huge-log.json", staged: false };
  if (isDemo("discard", "bigdiff", "lines")) return unstaged[0] ? { path: unstaged[0].path, staged: false } : null;
  return null;
}

/** What makes a file's diff change; the diff is refetched only when this changes. */
const sig = (f: FileChange | undefined) => (f ? `${f.kind}|${f.added}|${f.removed}|${f.oldPath}` : "");

interface Draft {
  summary: string;
  desc: string;
}

export function ChangesPanel({
  api,
  sessionId,
  offline,
  draftKey,
  onHistory,
  onBlame,
  restoreMessage,
  openMerge,
  example = false,
  overlaps,
  hidden = false,
}: {
  api: RepoApi;
  sessionId: string;
  offline: boolean;
  draftKey: string;
  onHistory: (path: string) => void;
  onBlame: (path: string) => void;
  /** Set after Ctrl+Z undid a commit: its message goes back into an empty box. */
  restoreMessage?: { message: string; nonce: number } | null;
  /** Set by the conflict banner: open the merge editor on this path. */
  openMerge?: { path: string; nonce: number } | null;
  /** The built-in example repo (메시지 만들기 stays off unless a provider is set). */
  example?: boolean;
  /** Early conflict warning: files also changed on other branches. */
  overlaps?: Map<string, Touch[]>;
  /** Another panel is shown: draws nothing but keeps the commit box and what is running. */
  hidden?: boolean;
}) {
  const { status, flash } = api;
  const [sel, setSel] = useState<Sel>(null);
  const [diff, setDiff] = useState<FileDiff | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffErr, setDiffErr] = useState<string | null>(null);
  const [ignoreWs, setIgnoreWs] = useState(false);
  // H3: hunk buttons wait until a diff fetched after the last mutation is on screen.
  const [mutating, setMutating] = useState(false);
  const [staleUntil, setStaleUntil] = useState(0);
  const [shownSeq, setShownSeq] = useState(0);
  const [busyPaths, setBusyPaths] = useState<Set<string>>(new Set());
  const initial = useMemo(() => readDraft<Draft>(draftKey, { summary: isDemo("main") ? "Tune graph scroll buffer" : "", desc: "" }), [draftKey]);
  const [summary, setSummary] = useState(initial.summary);
  const [desc, setDesc] = useState(initial.desc);
  const [amend, setAmend] = useState(false);
  const [signOff, setSignOff] = useState(() => getPrefs().signOff);
  const [noVerify, setNoVerify] = useState(false);
  // 서명: null = the repo's commit.gpgSign, remembered per repo.
  const signKey = `ratatosk.sign:${draftKey}`;
  const [sign, setSignState] = useState<boolean | null>(() => readJson<boolean | null>(signKey, null));
  const setSign = (v: boolean | null) => {
    setSignState(v);
    writeJson(signKey, v);
  };
  const [coAuthors, setCoAuthors] = useState<Person[]>([]);
  const [showOpts, setShowOpts] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [discard, setDiscard] = useState<string[] | null>(null);
  /** Conflicted file to stage as it is: its text still has markers, or couldn't be checked. */
  const [unresolved, setUnresolved] = useState<{ path: string; checked: boolean } | null>(null);
  const [unlockPath, setUnlockPath] = useState<string | null>(null);
  const [confirmHunk, setConfirmHunk] = useState<{ index: number; hunk: Hunk; lines: number[] | null } | null>(null);
  /** Bumped when a file is opened from the keyboard: focus goes into its diff. */
  const [focusNonce, setFocusNonce] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const host = useContext(DiffHost);
  const demoDone = useRef(false);
  const diffSeq = useRef(0);
  const menu = useMenu();
  const templateTried = useRef(false);
  /** Connected without the server program: no merge editor, no LFS commands. */
  const agentless = api.info.watchMode.includes("agentless");
  const [mergePath, setMergePath] = useState<string | null>(null);
  // LFS locks, for the file menu; null when the repo has no LFS server (or LFS at all).
  const [locks, setLocks] = useState<LfsLockInfo[] | null>(null);
  const loadLocks = useCallback(() => {
    if (!api.info.lfs || agentless) return;
    call(sessionId, { type: "lfsLocks" }, "lfsLocks")
      .then((r) => setLocks(r.locks))
      .catch(() => setLocks(null));
  }, [sessionId, api.info.lfs, agentless]);
  useEffect(() => loadLocks(), [loadLocks, api.gen]);
  useEffect(() => {
    if (openMerge) setMergePath(openMerge.path);
  }, [openMerge]);

  const conflicted = useMemo(() => (status?.unstaged ?? []).filter((f) => f.kind === "conflicted"), [status]);
  const unstaged = useMemo(() => (status?.unstaged ?? []).filter((f) => f.kind !== "conflicted"), [status]);
  const staged = status?.staged ?? [];

  // Its diff covers the graph: gone while another panel is shown.
  useEffect(() => {
    if (hidden) setSel(null);
  }, [hidden]);

  // Commit draft survives tab switches, remounts and reconnects.
  useEffect(() => {
    writeDraft(draftKey, summary || desc ? { summary, desc } : null);
  }, [draftKey, summary, desc]);

  // Prefill from commit.template once, when the box is empty.
  useEffect(() => {
    if (templateTried.current || offline || summary || desc) return;
    templateTried.current = true;
    call(sessionId, { type: "commitTemplate" }, "template")
      .then((r) => {
        if (!r.text) return;
        const tpl = parseTemplate(r.text);
        setSummary((s) => s || tpl.summary);
        setDesc((d) => d || tpl.description);
      })
      .catch(() => {});
  }, [sessionId, offline]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!restoreMessage) return;
    const back = splitMessage(restoreMessage.message);
    setSummary((s) => s || back.summary);
    setDesc((d) => d || back.description);
    setCoAuthors((c) => (c.length ? c : back.coAuthors));
  }, [restoreMessage]);

  // During a merge, cherry-pick or revert, start from git's own message (.git/MERGE_MSG), the
  // one 계속 would use. Once per operation, and only into an empty box.
  const mergeMsgFor = useRef<string | null>(null);
  /** What the box was prefilled with, so it can be cleared again when the operation ends untouched. */
  const prefilled = useRef<{ summary: string; desc: string } | null>(null);
  // A waiting `merge --squash` is the same, with its message in .git/SQUASH_MSG.
  const squash = !!status?.squash;
  const opKey = squash ? `squash:${api.info.headSha ?? ""}` : status?.operation && status.operation !== "bisect" ? `${status.operation}:${api.info.headSha ?? ""}` : null;
  useEffect(() => {
    if (!status) return;
    if (status.operation || status.squash) return;
    mergeMsgFor.current = null;
    const p = prefilled.current;
    if (!p) return;
    prefilled.current = null;
    setSummary((s) => (s === p.summary ? "" : s));
    setDesc((d) => (d === p.desc ? "" : d));
  }, [status?.operation, status?.squash]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!opKey || offline || mergeMsgFor.current === opKey) return;
    mergeMsgFor.current = opKey;
    if (summary || desc) return;
    call(sessionId, { type: "blob", rev: null, path: squash ? ".git/SQUASH_MSG" : ".git/MERGE_MSG", maxBytes: 64 * 1024 }, "blob")
      .then((r) => {
        const text = new TextDecoder().decode(Uint8Array.from(atob(r.data), (c) => c.charCodeAt(0)));
        const msg = parseTemplate(text);
        prefilled.current = { summary: msg.summary, desc: msg.description };
        setSummary((s) => s || msg.summary);
        setDesc((d) => d || msg.description);
      })
      .catch(() => {
        /* no MERGE_MSG (a linked worktree keeps it elsewhere): leave the box empty */
      });
  }, [opKey, offline, sessionId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!status || demoDone.current) return;
    demoDone.current = true;
    const s = demoSel(status.unstaged);
    if (s) setSel(s);
    if (isDemo("discard") && status.unstaged[0]) setDiscard([status.unstaged[0].path]);
  }, [status]);

  // Follow the selected file across lists; drop it when it is gone.
  useEffect(() => {
    if (!sel || !status) return;
    const inList = (st: boolean) => (st ? status.staged : status.unstaged).some((f) => f.path === sel.path);
    if (inList(sel.staged)) return;
    if (inList(!sel.staged)) setSel({ path: sel.path, staged: !sel.staged });
    else setSel(null);
  }, [status]); // eslint-disable-line react-hooks/exhaustive-deps

  const selChange = sel ? (sel.staged ? staged : (status?.unstaged ?? [])).find((f) => f.path === sel.path) : undefined;
  const selSig = sig(selChange);
  const flashedSel = sel && flash.paths.has(sel.path) ? flash.nonce : 0;
  const [reloadTick, setReloadTick] = useState(0);

  // M2: refetch only when the selected file itself changed (or a mutation asked for it).
  useEffect(() => {
    if (!sel) {
      setDiff(null);
      return;
    }
    const seq = ++diffSeq.current;
    setDiffLoading(true);
    setDiffErr(null);
    call(sessionId, { type: "diff", target: { type: sel.staged ? "staged" : "unstaged" }, path: sel.path, ignoreWhitespace: ignoreWs }, "diff")
      .then((r) => {
        if (seq !== diffSeq.current) return;
        setDiff(r.diff);
        setShownSeq(seq);
      })
      .catch((e) => seq === diffSeq.current && (setDiff(null), setDiffErr(toRpcError(e).message)))
      .finally(() => seq === diffSeq.current && setDiffLoading(false));
  }, [sel?.path, sel?.staged, selSig, flashedSel, reloadTick, ignoreWs, sessionId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setDiff(null);
  }, [sel?.path, sel?.staged]);

  const withPaths = async (paths: string[], fn: () => Promise<boolean>) => {
    setBusyPaths((s) => new Set([...s, ...paths]));
    await fn();
    setBusyPaths((s) => {
      const n = new Set(s);
      paths.forEach((p) => n.delete(p));
      return n;
    });
  };
  const stage = (paths: string[]) => withPaths(paths, () => api.run({ type: "stage", paths }, t("스테이징하지 못했습니다")));
  const unstage = (paths: string[]) => withPaths(paths, () => api.run({ type: "unstage", paths }, t("빼지 못했습니다")));
  /** "해결한 것으로 스테이징": asks first when the file still has conflict markers. */
  const stageResolved = (path: string) =>
    withPaths([path], async () => {
      try {
        const r = await call(sessionId, { type: "blob", rev: null, path, maxBytes: 2 * 1024 * 1024, raw: true }, "blob");
        if (r.truncated || hasConflictMarkers(atob(r.data))) {
          setUnresolved({ path, checked: !r.truncated });
          return false;
        }
      } catch (e) {
        // Deleted in the work tree: no markers, staging records the deletion.
        if (toRpcError(e).code !== "notFound") {
          setUnresolved({ path, checked: false });
          return false;
        }
      }
      return api.run({ type: "stage", paths: [path] }, t("스테이징하지 못했습니다"));
    });

  const onConflict = useCallback(
    (err: RpcError) => {
      if (err.code !== "conflict") return false;
      api.toast({ kind: "info", text: t("바뀐 내용이 달라졌습니다. 다시 시도하세요.") });
      setReloadTick((x) => x + 1);
      return true;
    },
    [api],
  );

  // Every hunk/line mutation: buttons stay off until a newer diff arrives.
  const mutateDiff = async (req: Parameters<RepoApi["run"]>[0], failTitle: string) => {
    setMutating(true);
    setStaleUntil(diffSeq.current + 1);
    await api.run(req, failTitle, { onError: onConflict });
    setMutating(false);
    setReloadTick((x) => x + 1);
  };

  const onHunk = (index: number, hunk: Hunk, action: HunkAction) => {
    if (!sel) return;
    if (action === "discard") return setConfirmHunk({ index, hunk, lines: null });
    void mutateDiff(
      { type: "stageHunk", path: sel.path, hunk: index, reverse: action === "unstage", hunkId: hunk.id || null },
      action === "unstage" ? t("이 부분을 빼지 못했습니다") : t("이 부분을 스테이징하지 못했습니다"),
    );
  };

  const onLines = (index: number, hunk: Hunk, lines: number[], action: HunkAction) => {
    if (!sel) return;
    if (action === "discard") return setConfirmHunk({ index, hunk, lines });
    if (coversHunk({ hunk: index, lines }, hunk)) return onHunk(index, hunk, action);
    void mutateDiff(
      { type: "stageLines", path: sel.path, hunk: index, lines, reverse: action === "unstage", hunkId: hunk.id || null },
      action === "unstage" ? t("선택한 줄을 빼지 못했습니다") : t("선택한 줄을 스테이징하지 못했습니다"),
    );
  };

  const busy = offline || mutating || diffLoading || shownSeq < staleUntil;

  const canCommit = !offline && !committing && summary.trim().length > 0 && (staged.length > 0 || amend) && conflicted.length === 0;
  const commitBlock = offline
    ? t("연결이 끊겼습니다")
    : conflicted.length
      ? t("충돌을 먼저 푸세요")
      : staged.length === 0 && !amend
        ? t("스테이징된 파일이 없습니다")
        : !summary.trim()
          ? t("커밋 메시지를 쓰세요")
          : undefined;

  // Undo the last commit: only when it isn't pushed and isn't a merge.
  const headRow = api.headRow !== null ? api.get(api.headRow) : undefined;
  const canUndo = !offline && !status?.operation && !status?.squash && !!api.info.headSha && !!headRow && headRow.parents.length === 1 && (!status?.upstream || (status?.ahead ?? 0) > 0);
  const putBack = (message: string) => {
    const back = splitMessage(message);
    setSummary((s) => s || back.summary);
    setDesc((d) => d || back.description);
    setCoAuthors((c) => (c.length ? c : back.coAuthors));
    return back;
  };
  /** Soft-resets the last commit and puts its message back in an empty commit box. */
  const undoLast = async () => {
    let msg: string | undefined;
    if (api.info.headSha) {
      try {
        msg = (await call(sessionId, { type: "commitDetail", sha: api.info.headSha }, "commitDetail")).detail.message;
      } catch {
        msg = undefined;
      }
    }
    const ok = await api.run({ type: "reset", target: "HEAD~1", mode: "soft" }, t("마지막 커밋을 풀지 못했습니다"));
    if (!ok) return;
    const back = msg ? putBack(msg) : undefined;
    let undoId: number | null = null;
    try {
      const { undo } = await call(sessionId, { type: "undoInfo" }, "undo");
      if (undo?.kind === "reset") undoId = undo.id;
    } catch {
      /* no undo button on the toast */
    }
    undoneToast(!!msg, undoId === null ? undefined : () => void restoreCommit(undoId, back));
  };
  const undoneToast = (message: boolean, undo?: () => void) =>
    api.toast(
      {
        kind: "info",
        text: t("마지막 커밋을 풀었습니다"),
        sub: message ? t("파일은 스테이징된 채로, 메시지는 커밋 칸에 남겼습니다.") : t("바뀐 파일은 스테이징된 채로 남았습니다."),
        action: undo ? { label: t("되돌리기"), run: undo } : undefined,
      },
      undo ? 8000 : 5000,
    );
  /** Runs one step of the server's undo journal, which refuses when HEAD has moved since. */
  const journalUndo = (id: number) =>
    api.run({ type: "undo", id }, t("되돌리지 못했습니다"), {
      onError: (err) => {
        if (err.code !== "conflict") return false;
        api.setError({ title: t("되돌리지 못했습니다"), hint: t("그 뒤에 저장소가 바뀌었습니다. 바뀐 내용을 정리한 뒤 다시 시도하세요."), detail: err.message });
        return true;
      },
    });
  /** Brings the unpicked commit back and takes its untouched message out of the box again. */
  const restoreCommit = async (id: number, back: ReturnType<typeof splitMessage> | undefined) => {
    if (!(await journalUndo(id))) return;
    if (back) {
      setSummary((s) => (s === back.summary ? "" : s));
      setDesc((d) => (d === back.description ? "" : d));
      setCoAuthors((c) => (c === back.coAuthors ? [] : c));
    }
    api.toast({ kind: "info", text: t("되돌렸습니다") }, 5000);
  };
  /** Undoes the commit just made. */
  const undoCommit = async (id: number, message: string) => {
    if (!(await journalUndo(id))) return;
    putBack(message);
    undoneToast(true);
  };

  const commit = async () => {
    if (!canCommit) return;
    setCommitting(true);
    const base = desc.trim() ? `${summary.trim()}\n\n${desc.trim()}` : summary.trim();
    const message = withCoAuthors(base, coAuthors);
    // A commit that ends a merge or starts the history has no plain "one back" to go to.
    const plain = !amend && !status?.operation && !!api.info.headSha;
    const ok = await api.run({ type: "commit", message, amend, signOff, noVerify, sign }, t("커밋하지 못했습니다"));
    setCommitting(false);
    if (!ok) return;
    // Clear what was committed; what was typed while git ran stays.
    setSummary((s) => (s === summary ? "" : s));
    setDesc((d) => (d === desc ? "" : d));
    setAmend((a) => (a === amend ? false : a));
    setCoAuthors((c) => (c === coAuthors ? [] : c));
    if (amend) return void api.toast({ kind: "info", text: t("Amend했습니다"), sub: summary.trim() }, 5000);
    let undoId: number | null = null;
    if (plain) {
      try {
        const { undo } = await call(sessionId, { type: "undoInfo" }, "undo");
        if (undo?.kind === "commit") undoId = undo.id;
      } catch {
        /* no undo button on the toast */
      }
    }
    api.toast({ kind: "info", text: t("커밋했습니다"), sub: summary.trim(), action: undoId !== null ? { label: t("되돌리기"), run: () => void undoCommit(undoId, message) } : undefined }, 8000);
  };

  const toggleAmend = async (v: boolean) => {
    setAmend(v);
    if (v && !summary.trim() && api.info.headSha) {
      try {
        const d = await call(sessionId, { type: "commitDetail", sha: api.info.headSha }, "commitDetail");
        const [first, ...rest] = d.detail.message.split("\n");
        setSummary(first);
        setDesc(rest.join("\n").trim());
      } catch (e) {
        api.readError(t("마지막 커밋을 읽지 못했습니다"), e);
      }
    }
  };

  const onCommitKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void commit();
    }
  };

  const pickCoAuthor = (el: HTMLElement) => {
    const people = recentAuthors(api.loadedRows(), undefined, 12).filter((p) => !coAuthors.some((c) => c.email === p.email));
    const items: MenuItem[] = people.length
      ? [{ kind: "header", label: t("최근 작성자") }, ...people.map((p) => ({ label: `${p.name} <${p.email}>`, onSelect: () => setCoAuthors((c) => [...c, p]) }))]
      : [{ label: t("아직 고를 사람이 없습니다"), disabled: true, onSelect: () => {} }];
    menu.openAt(el, items);
  };

  const fileMenu = (e: React.MouseEvent, f: FileChange, isStaged: boolean) => {
    const items: MenuItem[] = [];
    if (isStaged) items.push({ label: t("빼기"), icon: <Minus size={13} />, onSelect: () => void unstage([f.path]) });
    else {
      if (f.kind === "conflicted") items.push({ label: t("해결한 것으로 스테이징"), icon: <Check size={13} />, onSelect: () => void stageResolved(f.path) });
      else items.push({ label: t("스테이징"), icon: <Plus size={13} />, onSelect: () => void stage([f.path]) });
      items.push({ label: t("변경 버리기"), icon: <Trash2 size={13} />, danger: true, onSelect: () => setDiscard([f.path]) });
    }
    if (f.kind === "conflicted") {
      items.push({ kind: "sep" });
      if (f.added !== null)
        items.push({
          label: t("병합 편집기에서 풀기…"),
          icon: <GitMerge size={13} />,
          disabled: agentless,
          tip: agentless ? t("설치 없이 연결한 서버에서는 쓸 수 없습니다") : undefined,
          onSelect: () => setMergePath(f.path),
        });
      items.push({ label: t("우리 것으로 해결"), onSelect: () => void resolve(f.path, "ours") });
      items.push({ label: t("상대 것으로 해결"), onSelect: () => void resolve(f.path, "theirs") });
    }
    items.push({ kind: "sep" });
    items.push({ label: t("파일 기록"), icon: <History size={13} />, onSelect: () => onHistory(f.path) });
    items.push({ label: t("줄별 작성자 보기"), icon: <FileClock size={13} />, disabled: f.kind === "untracked" || f.kind === "added", onSelect: () => onBlame(f.path) });
    if (f.kind === "untracked") {
      items.push({ kind: "sep" });
      for (const pat of ignoreOptions(f.path)) items.push({ label: t("{pattern} 무시", { pattern: pat }), icon: <EyeOff size={13} />, onSelect: () => void api.run({ type: "ignore", pattern: pat }, t("무시 목록에 넣지 못했습니다")) });
    }
    if (f.lfs && locks) {
      const lock = locks.find((l) => l.path === f.path);
      items.push({ kind: "sep" });
      if (!lock) items.push({ label: t("LFS 잠그기"), icon: <Lock size={13} />, tip: t("다른 사람이 이 파일을 Push하지 못하게 잠급니다"), onSelect: () => void lfsRun({ type: "lfsLock", path: f.path }, t("잠그지 못했습니다")) });
      // Every file listed here has changes, and git lfs unlocks a changed file only with --force.
      // For our own lock that is safe; ask first, since the changes are not pushed yet.
      else if (lock.ours !== false) items.push({ label: t("LFS 잠금 풀기"), icon: <LockOpen size={13} />, onSelect: () => setUnlockPath(f.path) });
      else
        items.push({
          label: t("{owner}의 잠금 강제로 풀기", { owner: lock.owner ?? t("다른 사람") }),
          icon: <LockOpen size={13} />,
          danger: true,
          tip: t("관리자만 할 수 있습니다"),
          onSelect: () => void lfsRun({ type: "lfsUnlock", path: f.path, force: true }, t("잠금을 풀지 못했습니다")),
        });
    }
    items.push({ kind: "sep" });
    items.push({ label: t("경로 복사"), icon: <Copy size={13} />, onSelect: () => void navigator.clipboard.writeText(f.path).catch(() => {}) });
    menu.open(e, items);
  };

  const lfsRun = async (req: Request, fail: string) => {
    if (await api.run(req, fail)) loadLocks();
  };

  const resolve = (path: string, side: "ours" | "theirs") =>
    withPaths([path], () => api.run({ type: "resolveConflict", path, side }, t("충돌을 풀지 못했습니다")));

  const total = useMemo(() => changedCount(status?.staged ?? [], status?.unstaged ?? []), [status]);
  const branchLabel = status ? status.branch ?? t("분리된 HEAD · {sha}", { sha: api.info.headSha?.slice(0, 7) ?? "" }) : api.info.headBranch ?? "";
  const len = summary.length;

  /** Always the latest handlers, so the memoized rows below never re-render for a new closure. */
  const rowApi = useRef<RowApi>(null as unknown as RowApi);
  rowApi.current = {
    select: (path, isStaged, via) => {
      setSel({ path, staged: isStaged });
      // Enter asks the diff for focus; a click or ↑/↓ clears the request so a pane opened
      // later doesn't take focus from the list.
      setFocusNonce((x) => (via === "key" ? x + 1 : 0));
    },
    stage,
    stageResolved,
    unstage,
    menu: fileMenu,
    merge: setMergePath,
    resolve,
    discard: setDiscard,
  };

  const list = (files: FileChange[], isStaged: boolean) =>
    files.map((f) => (
      <ChangeRow
        key={f.path}
        f={f}
        isStaged={isStaged}
        selected={sel?.path === f.path && sel.staged === isStaged}
        flashing={flash.paths.has(f.path)}
        flashKey={flash.nonce}
        busy={busyPaths.has(f.path)}
        offline={offline}
        agentless={agentless}
        touches={overlaps?.get(f.path)}
        rowApi={rowApi}
      />
    ));

  const fade = useScrollFade<HTMLDivElement>();

  // The picked file's diff takes over the graph pane. Its list order (conflicts, unstaged, then
  // staged) drives the previous/next buttons.
  const order = useMemo(
    () => [...[...conflicted, ...unstaged].map((f) => ({ path: f.path, staged: false })), ...staged.map((f) => ({ path: f.path, staged: true }))],
    [conflicted, unstaged, staged],
  );
  const selIndex = sel ? order.findIndex((o) => o.path === sel.path && o.staged === sel.staged) : -1;
  const closeDiff = useCallback(() => {
    // Focus goes back to the file's row.
    const row = rootRef.current?.querySelector<HTMLElement>(".f.cur");
    setSel(null);
    row?.focus();
  }, []);
  const stepFile = useCallback(
    (step: -1 | 1) => {
      const next = order[selIndex + step];
      if (next) setSel(next);
    },
    [order, selIndex],
  );
  // Keep the picked row in sight when the diff pane steps through the files.
  useEffect(() => {
    rootRef.current?.querySelector(".f.cur")?.scrollIntoView({ block: "nearest" });
  }, [sel?.path, sel?.staged]);

  const selBusy = offline || (!!sel && busyPaths.has(sel.path));
  /** A file button in the diff header; a narrow header keeps only its icon. */
  const fileBtn = (compact: boolean, label: string, icon: React.ReactNode, onClick: () => void, primary = false) => (
    <Button
      variant={primary ? "primary" : "default"}
      className={cx("dov-btn", compact && "icon")}
      tip={compact ? label : undefined}
      aria-label={compact ? label : undefined}
      disabled={selBusy}
      onClick={onClick}
    >
      {icon}
      {!compact && label}
    </Button>
  );
  const fileActions =
    !sel || !selChange
      ? undefined
      : (compact: boolean) =>
          sel.staged ? (
            fileBtn(compact, t("파일 빼기"), <Minus size={14} />, () => void unstage([sel.path]))
          ) : selChange.kind === "conflicted" ? (
            <>
              {selChange.added !== null && !agentless && (
                <IconButton tip={t("병합 편집기에서 풀기")} disabled={selBusy} onClick={() => setMergePath(sel.path)}>
                  <GitMerge size={15} />
                </IconButton>
              )}
              {fileBtn(compact, t("해결한 것으로 스테이징"), <Check size={14} />, () => void stageResolved(sel.path))}
            </>
          ) : (
            <>
              <IconButton tip={t("변경 버리기")} className="danger" disabled={selBusy} onClick={() => setDiscard([sel.path])}>
                <Trash2 size={15} />
              </IconButton>
              {fileBtn(compact, t("파일 스테이징"), <Plus size={14} />, () => void stage([sel.path]), true)}
            </>
          );
  const diffPane =
    sel && host
      ? createPortal(
          <Suspense fallback={null}>
            <DiffOverlay
              diff={diff}
              loading={diffLoading}
              error={diffErr}
              path={sel.path}
              side={sel.staged ? "staged" : "unstaged"}
              kind={selChange?.kind}
              counts={selChange ? { added: selChange.added, removed: selChange.removed } : undefined}
              busy={busy}
              onHunk={onHunk}
              onLines={onLines}
              ignoreWs={ignoreWs}
              onToggleWs={() => setIgnoreWs(!ignoreWs)}
              sessionId={sessionId}
              revs={sel.staged ? { before: selChange?.kind === "added" ? undefined : "HEAD", after: ":" } : { before: selChange?.kind === "untracked" ? undefined : ":", after: selChange?.kind === "deleted" ? undefined : null }}
              state={
                selChange?.kind === "conflicted"
                  ? { label: t("충돌"), tone: "conflict" }
                  : sel.staged
                    ? { label: t("스테이징됨"), tone: "staged" }
                    : { label: t("스테이징 안 됨"), tone: "unstaged" }
              }
              actions={fileActions}
              nav={selIndex >= 0 ? { index: selIndex, total: order.length, go: stepFile } : undefined}
              focusNonce={focusNonce}
              onClose={closeDiff}
            />
          </Suspense>,
          host,
        )
      : null;

  if (hidden) return null;
  return (
    <div className="panel-body" ref={rootRef}>
      <div className="phead">
        <GitBranch size={14} />
        <b className="ellipsis" data-tip={branchLabel.length > 28 ? branchLabel : undefined}>
          {branchLabel}
        </b>
        <span className="nowrap">· {t("파일 {n}개", { n: total })}</span>
      </div>

      <div className={cx("panel-scroll", fade.cls)} ref={fade.ref}>
        {!status ? (
          <div className="blk">
            {[0, 1, 2].map((i) => (
              <div key={i} className="f skel">
                <span className="sk sk-badge" />
                <span className="sk" style={{ width: 120 + i * 40 }} />
              </div>
            ))}
          </div>
        ) : total === 0 ? (
          <div className="empty-state tall">
            <CircleCheck size={22} />
            <b>{t("바뀐 파일이 없습니다")}</b>
            <span className="dim">{t("서버에서 파일이 바뀌면 바로 여기에 나타납니다.")}</span>
          </div>
        ) : (
          <>
            {conflicted.length > 0 && (
              <div className="blk">
                <div className="bh conflict">
                  {t("충돌")} {conflicted.length}
                </div>
                <div role="listbox" aria-label={t("충돌")}>
                  {list(conflicted, false)}
                </div>
              </div>
            )}
            <div className="blk" data-tour="changes">
              <div className="bh">
                {t("스테이징 안 됨")} {unstaged.length}
                {unstaged.length > 0 && (
                  <Button variant={conflicted.length ? "default" : "primary"} className="xs" disabled={offline} onClick={() => stage(unstaged.map((f) => f.path))}>
                    {t("모두 스테이징")}
                  </Button>
                )}
              </div>
              <div role="listbox" aria-label={t("스테이징 안 됨")}>
                {list(unstaged, false)}
              </div>
              {unstaged.length === 0 && <div className="blk-empty">{t("없음")}</div>}
            </div>
            <div className="blk">
              <div className="bh">
                {t("스테이징됨")} {staged.length}
                {staged.length > 0 && (
                  <Button className="xs" disabled={offline} onClick={() => unstage(staged.map((f) => f.path))}>
                    {t("모두 빼기")}
                  </Button>
                )}
              </div>
              <div role="listbox" aria-label={t("스테이징됨")}>
                {list(staged, true)}
              </div>
              {staged.length === 0 && <div className="blk-empty">{t("위에서 파일을 골라 스테이징하세요.")}</div>}
            </div>
          </>
        )}
      </div>

      <div className="commit" data-tour="commit">
        {conflicted.length > 0 && (
          <div className="commit-warn">
            <TriangleAlert size={13} />
            {t("충돌 파일 {n}개를 먼저 푸세요", { n: conflicted.length })}
          </div>
        )}
        <div className="commit-sum">
          <input
            className="input"
            placeholder={t("커밋 메시지")}
            value={summary}
            onChange={(e) => setSummary(e.target.value)}
            onKeyDown={onCommitKey}
            disabled={offline}
            aria-label={t("커밋 메시지")}
          />
        </div>
        <textarea
          className="input ta"
          placeholder={t("설명 (선택)")}
          value={desc}
          onChange={(e) => setDesc(e.target.value)}
          onKeyDown={onCommitKey}
          disabled={offline}
          aria-label={t("설명")}
        />
        {coAuthors.length > 0 && (
          <div className="coauthors">
            <Users size={13} />
            {coAuthors.map((p) => (
              <span key={p.email} className="chip" data-tip={p.email}>
                {p.name}
                <button type="button" aria-label={t("빼기")} onClick={() => setCoAuthors((c) => c.filter((x) => x.email !== p.email))}>
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
        )}
        {showOpts && (
          <div className="commit-opts">
            <Checkbox checked={signOff} onChange={setSignOff} label={t("Signed-off-by 붙이기")} disabled={offline} />
            <Checkbox checked={noVerify} onChange={setNoVerify} label={t("훅 건너뛰기")} disabled={offline} />
            <span className="commit-sign">
              {t("서명")}
              <Select<"repo" | "on" | "off">
                label={t("서명")}
                className="sm"
                value={sign === null ? "repo" : sign ? "on" : "off"}
                options={[
                  { value: "repo", label: t("저장소 설정대로"), hint: t("git 설정 commit.gpgSign을 따릅니다") },
                  { value: "on", label: t("켜기") },
                  { value: "off", label: t("끄기") },
                ]}
                onChange={(v) => setSign(v === "repo" ? null : v === "on")}
                disabled={offline}
              />
            </span>
          </div>
        )}
        <div className="crow">
          <Checkbox checked={amend} onChange={toggleAmend} label="Amend" tip={t("새 커밋 대신 마지막 커밋에 덧붙여 다시 만듭니다")} disabled={offline || !api.info.headSha} />
          <AiMessageButton
            api={api}
            sessionId={sessionId}
            staged={staged}
            branch={status?.branch ?? null}
            offline={offline}
            example={example}
            current={{ summary, desc }}
            onWrite={(s, d) => {
              setSummary(s);
              setDesc(d);
            }}
          />
          <IconButton tip={t("공동 작성자 추가")} className="sm" disabled={offline} onClick={(e) => pickCoAuthor(e.currentTarget)}>
            <UserPlus size={14} />
          </IconButton>
          <IconButton tip={t("커밋 옵션")} className="sm" active={showOpts || signOff || noVerify || sign !== null} aria-pressed={showOpts} onClick={() => setShowOpts(!showOpts)}>
            <Settings2 size={14} />
          </IconButton>
          <span className={cx("cnt mono", len > 72 && "over")} data-tip={t("첫 줄은 72자 안쪽이 읽기 좋습니다")}>
            {len}/72
          </span>
          <span className="tip-wrap" data-tip={commitBlock} data-tip-kbd={commitBlock ? undefined : "Ctrl Enter"}>
            <Button variant="primary" className="cbtn" disabled={!canCommit} onClick={commit}>
              {committing ? <Spinner /> : <Check size={14} strokeWidth={2.6} />}
              {amend ? "Amend" : t("커밋")}
            </Button>
          </span>
        </div>
        {canUndo && (
          <button type="button" className="link-btn undo-last" onClick={() => void undoLast()} data-tip={t("Push 전인 마지막 커밋을 풉니다. 파일은 스테이징된 채로, 메시지는 커밋 칸에 남깁니다.")}>
            <Undo2 size={12} />
            {t("마지막 커밋 풀기")}
          </button>
        )}
      </div>

      {discard && (
        <ConfirmDialog
          title={t("변경 버리기")}
          danger
          confirmLabel={t("버리기")}
          message={
            discard.length === 1
              ? t("{name:의} 스테이징 안 된 변경을 버립니다. 새 파일이면 지워집니다. 되돌릴 수 없습니다.", { name: splitPath(discard[0]).name })
              : t("파일 {n}개의 스테이징 안 된 변경을 버립니다. 새 파일은 지워집니다. 되돌릴 수 없습니다.", { n: discard.length })
          }
          onConfirm={() => withPaths(discard, () => api.run({ type: "discard", paths: discard }, t("변경을 버리지 못했습니다")))}
          onClose={() => setDiscard(null)}
        />
      )}
      {confirmHunk && sel && (
        <ConfirmDialog
          title={confirmHunk.lines ? t("선택한 줄 버리기") : t("이 부분 버리기")}
          danger
          confirmLabel={t("버리기")}
          message={confirmHunk.lines ? t("고른 줄 {n}개의 변경을 작업 폴더에서 버립니다. 되돌릴 수 없습니다.", { n: confirmHunk.lines.length }) : t("이 부분의 변경을 작업 폴더에서 버립니다. 되돌릴 수 없습니다.")}
          onConfirm={() =>
            void mutateDiff(
              { type: "discardHunk", path: sel.path, hunk: confirmHunk.index, lines: confirmHunk.lines, hunkId: confirmHunk.hunk.id || null },
              t("변경을 버리지 못했습니다"),
            )
          }
          onClose={() => setConfirmHunk(null)}
        />
      )}
      {unresolved && (
        <ConfirmDialog
          title={t("해결한 것으로 스테이징")}
          danger
          confirmLabel={t("그대로 스테이징")}
          message={
            unresolved.checked
              ? t("{name}에 충돌 표시(<<<<<<<, >>>>>>>)가 남아 있습니다. 그대로 스테이징하면 표시까지 커밋됩니다.", { name: splitPath(unresolved.path).name })
              : t("{name}에 충돌 표시가 남았는지 확인하지 못했습니다. 모두 고친 파일이면 스테이징하세요.", { name: splitPath(unresolved.path).name })
          }
          onConfirm={() => void stage([unresolved.path])}
          onClose={() => setUnresolved(null)}
        />
      )}
      {unlockPath && (
        <ConfirmDialog
          title={t("LFS 잠금 풀기")}
          confirmLabel={t("풀기")}
          message={t("{name}에 아직 커밋하지 않은 변경이 있습니다. 잠금을 풀면 다른 사람이 이 파일을 먼저 Push할 수 있습니다.", { name: splitPath(unlockPath).name })}
          onConfirm={() => void lfsRun({ type: "lfsUnlock", path: unlockPath, force: true }, t("잠금을 풀지 못했습니다"))}
          onClose={() => setUnlockPath(null)}
        />
      )}
      {mergePath && (
        <Suspense fallback={null}>
          <MergeEditor
            sessionId={sessionId}
            path={mergePath}
            head={{
              operation: status?.operation ?? null,
              branch: status?.branch ?? null,
              headSha: api.info.headSha,
              branches: [...(api.refs?.local ?? []), ...(api.refs?.remotes.flatMap((r) => r.branches) ?? [])],
            }}
            onSave={(content) => api.run({ type: "writeFile", path: mergePath, contentBase64: content, stage: true }, t("병합 결과를 저장하지 못했습니다"))}
            onResolve={(side) => {
              setMergePath(null);
              void resolve(mergePath, side);
            }}
            onClose={() => setMergePath(null)}
          />
        </Suspense>
      )}
      {menu.node}
      {diffPane}
    </div>
  );
}
