import { useEffect, useMemo, useRef, useState } from "react";
import { Check, CircleCheck, GitBranch, GitMerge, Minus, Plus, TriangleAlert, Undo2 } from "lucide-react";
import { call, toRpcError } from "../bridge";
import type { FileChange, FileDiff } from "../protocol";
import { changedCount } from "../core/changes";
import { splitPath } from "../core/text";
import { isDemo } from "../demo";
import { t } from "../i18n";
import { Button, Checkbox, ConfirmDialog, IconButton, Spinner } from "../ui/primitives";
import { cx } from "../ui/util";
import { DiffView } from "./DiffView";
import { FileRow } from "./FileRow";
import type { RepoApi } from "./useRepo";

type Sel = { path: string; staged: boolean } | null;

function demoSel(unstaged: FileChange[]): Sel {
  if (isDemo("binary")) return { path: "assets/logo.png", staged: false };
  if (isDemo("huge")) return { path: "data/fixtures/huge-log.json", staged: false };
  if (isDemo("main", "discard", "bigdiff")) return unstaged[0] ? { path: unstaged[0].path, staged: false } : null;
  return null;
}

export function ChangesPanel({ api, sessionId, offline }: { api: RepoApi; sessionId: string; offline: boolean }) {
  const { status, flash } = api;
  const [sel, setSel] = useState<Sel>(null);
  const [diff, setDiff] = useState<FileDiff | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffErr, setDiffErr] = useState<string | null>(null);
  const [busyHunk, setBusyHunk] = useState<number | null>(null);
  const [busyPaths, setBusyPaths] = useState<Set<string>>(new Set());
  const [summary, setSummary] = useState(isDemo("main") ? "Tune graph scroll buffer" : "");
  const [desc, setDesc] = useState("");
  const [amend, setAmend] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [discard, setDiscard] = useState<string[] | null>(null);
  const demoDone = useRef(false);
  const summaryRef = useRef<HTMLInputElement>(null);
  const diffSeq = useRef(0);

  const unstaged = status?.unstaged ?? [];
  const staged = status?.staged ?? [];
  const conflicted = unstaged.filter((f) => f.kind === "conflicted");

  // Demo presets pick a file once the status arrives.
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
    const inList = (staged: boolean) => (staged ? status.staged : status.unstaged).some((f) => f.path === sel.path);
    if (inList(sel.staged)) return;
    if (inList(!sel.staged)) setSel({ path: sel.path, staged: !sel.staged });
    else setSel(null);
  }, [status]); // eslint-disable-line react-hooks/exhaustive-deps

  // Load the diff for the selection; reload whenever status changes.
  useEffect(() => {
    if (!sel) {
      setDiff(null);
      return;
    }
    const seq = ++diffSeq.current;
    setDiffLoading(true);
    setDiffErr(null);
    call(sessionId, { type: "diff", target: { type: sel.staged ? "staged" : "unstaged" }, path: sel.path }, "diff")
      .then((r) => seq === diffSeq.current && setDiff(r.diff))
      .catch((e) => seq === diffSeq.current && (setDiff(null), setDiffErr(toRpcError(e).message)))
      .finally(() => seq === diffSeq.current && setDiffLoading(false));
  }, [sel?.path, sel?.staged, status, sessionId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    // A new selection should not show the previous file's diff.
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

  const hunk = async (i: number) => {
    if (!sel) return;
    setBusyHunk(i);
    await api.run({ type: "stageHunk", path: sel.path, hunk: i, reverse: sel.staged }, sel.staged ? t("이 부분을 빼지 못했습니다") : t("이 부분을 스테이징하지 못했습니다"));
    setBusyHunk(null);
  };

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

  const commit = async () => {
    if (!canCommit) return;
    setCommitting(true);
    const message = desc.trim() ? `${summary.trim()}\n\n${desc.trim()}` : summary.trim();
    const ok = await api.run({ type: "commit", message, amend }, t("커밋하지 못했습니다"));
    setCommitting(false);
    if (ok) {
      setSummary("");
      setDesc("");
      setAmend(false);
    }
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

  const total = useMemo(() => changedCount(staged, unstaged), [unstaged, staged]);
  const branchLabel = status ? status.branch ?? t("분리된 HEAD · {sha}", { sha: api.info.headSha?.slice(0, 7) ?? "" }) : api.info.headBranch ?? "";
  const len = summary.length;

  const list = (files: FileChange[], isStaged: boolean) =>
    files.map((f) => {
      const isSel = sel?.path === f.path && sel.staged === isStaged;
      const flashing = flash.paths.has(f.path);
      const busy = busyPaths.has(f.path);
      return (
        <FileRow
          key={`${f.path}${flashing ? `#${flash.nonce}` : ""}`}
          f={f}
          selected={isSel}
          flash={flashing}
          flashKey={flash.nonce}
          onClick={() => setSel({ path: f.path, staged: isStaged })}
          onDoubleClick={() => (isStaged ? unstage([f.path]) : stage([f.path]))}
          actions={
            busy ? (
              <span className="f-busy">
                <Spinner size={13} />
              </span>
            ) : isStaged ? (
              <IconButton tip={t("빼기")} className="sm" disabled={offline} onClick={() => unstage([f.path])}>
                <Minus size={14} />
              </IconButton>
            ) : (
              <>
                <IconButton tip={t("변경 버리기")} className="sm danger" disabled={offline} onClick={() => setDiscard([f.path])}>
                  <Undo2 size={14} />
                </IconButton>
                <IconButton tip={f.kind === "conflicted" ? t("해결한 것으로 스테이징") : t("스테이징")} className="sm" disabled={offline} onClick={() => stage([f.path])}>
                  <Plus size={14} />
                </IconButton>
              </>
            )
          }
        />
      );
    });

  const diffBlock = (forStaged: boolean) =>
    sel && sel.staged === forStaged ? (
      <DiffView
        diff={diff}
        loading={diffLoading}
        error={diffErr}
        path={sel.path}
        busyHunk={busyHunk}
        hunkAction={
          offline || conflicted.some((c) => c.path === sel.path)
            ? null
            : forStaged
              ? { label: t("빼기"), tip: t("이 부분 빼기"), kind: "unstage", run: hunk }
              : { label: t("스테이징"), tip: t("이 부분 스테이징"), kind: "stage", run: hunk }
        }
      />
    ) : null;

  return (
    <div className="panel-body">
      <div className="phead">
        <GitBranch size={14} />
        <b className="ellipsis" data-tip={branchLabel.length > 28 ? branchLabel : undefined}>
          {branchLabel}
        </b>
        <span className="nowrap">· {t("파일 {n}개", { n: total })}</span>
      </div>

      {status?.operation && (
        <div className="op-banner">
          <GitMerge size={15} />
          <div>
            <b>{status.operation === "merge" ? t("Merge 중") : t("{op} 중", { op: status.operation })}</b>
            <span>{conflicted.length ? t("충돌 파일이 {n}개 있습니다. 고친 뒤 스테이징하세요.", { n: conflicted.length }) : t("충돌을 모두 풀었습니다. 커밋하면 끝납니다.")}</span>
          </div>
        </div>
      )}

      <div className="panel-scroll">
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
            <div className="blk">
              <div className="bh">
                {t("스테이징 안 됨")} {unstaged.length}
                {unstaged.length > 0 && (
                  <Button variant="primary" className="xs" disabled={offline} onClick={() => stage(unstaged.map((f) => f.path))}>
                    {t("모두 스테이징")}
                  </Button>
                )}
              </div>
              <div role="listbox" aria-label={t("스테이징 안 됨")}>
                {list(unstaged, false)}
              </div>
              {unstaged.length === 0 && <div className="blk-empty">{t("없음")}</div>}
            </div>
            {diffBlock(false)}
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
            {diffBlock(true)}
          </>
        )}
      </div>

      <div className="commit">
        {conflicted.length > 0 && (
          <div className="commit-warn">
            <TriangleAlert size={13} />
            {t("충돌 파일 {n}개를 먼저 푸세요", { n: conflicted.length })}
          </div>
        )}
        <div className="commit-sum">
          <input
            ref={summaryRef}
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
        <div className="crow">
          <Checkbox checked={amend} onChange={toggleAmend} label="Amend" disabled={offline || !api.info.headSha} />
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
      </div>

      {discard && (
        <ConfirmDialog
          title={t("변경 버리기")}
          danger
          confirmLabel={t("버리기")}
          message={
            <>
              {discard.length === 1
                ? t("{name:의} 스테이징 안 된 변경을 버립니다. 새 파일이면 지워집니다. 되돌릴 수 없습니다.", { name: splitPath(discard[0]).name })
                : t("파일 {n}개의 스테이징 안 된 변경을 버립니다. 새 파일은 지워집니다. 되돌릴 수 없습니다.", { n: discard.length })}
            </>
          }
          onConfirm={() => withPaths(discard, () => api.run({ type: "discard", paths: discard }, t("변경을 버리지 못했습니다")))}
          onClose={() => setDiscard(null)}
        />
      )}
    </div>
  );
}
