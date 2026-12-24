import { Avatar } from "../ui/Avatar";
import { Suspense, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ArchiveRestore, ArrowRightLeft, Check, Copy, FileClock, History, ShieldAlert, ShieldCheck, ShieldX, Trash2 } from "lucide-react";
import { useMenu, type MenuItem } from "../ui/Menu";
import { call, toRpcError } from "../bridge";
import type { CommitDetail, DiffTarget, FileChange, FileDiff, GraphRow, SignatureInfo } from "../protocol";
import { reflow } from "../core/text";
import { cx } from "../ui/util";
import { absTime, fmtNum, relTime } from "../core/time";
import { t } from "../i18n";
import { Button, Details, IconButton, Spinner } from "../ui/primitives";
import { DiffHost, DiffOverlay } from "./DiffView";
import { FileRow } from "./FileRow";
import { RefChip } from "./Graph";

/** git's empty tree: the base for listing and diffing a stash's untracked files. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** Signature status from `%G?`: good is a check, problems are warnings, a bad signature is red. */
function SignatureBadge({ sig }: { sig: SignatureInfo }) {
  const label: Record<SignatureInfo["status"], string> = {
    good: t("확인된 서명"),
    untrusted: t("신뢰하지 않는 키의 서명"),
    bad: t("잘못된 서명"),
    unknownKey: t("모르는 키의 서명"),
    expired: t("만료된 키의 서명"),
    revoked: t("폐기된 키의 서명"),
    none: "",
  };
  const tone = sig.status === "good" ? "good" : sig.status === "bad" ? "bad" : "warn";
  const Icon = tone === "good" ? ShieldCheck : tone === "bad" ? ShieldX : ShieldAlert;
  const tip = [sig.signer, sig.key ? t("키 {key}", { key: sig.key }) : null].filter(Boolean).join(" · ") || undefined;
  return (
    <span className={cx("sig", tone)} data-tip={tip}>
      <Icon size={13} />
      {label[sig.status]}
    </span>
  );
}

export function CommitInfo({
  sessionId,
  sha,
  row,
  onJump,
  onHistory,
  onBlame,
  stash,
  stashActions,
}: {
  sessionId: string;
  sha: string;
  row: GraphRow | undefined;
  onJump: (sha: string) => void;
  onHistory?: (path: string) => void;
  onBlame?: (path: string, rev: string) => void;
  /** Showing a stash: the header says so and parents aren't commits to jump to. */
  stash?: { index: number; message: string };
  /** 적용 / Pop / 지우기 for the shown stash; a bare repository has nowhere to apply it. */
  stashActions?: { offline: boolean; bare: boolean; run: (action: "apply" | "pop" | "drop") => void };
}) {
  const menu = useMenu();
  /** Bumped when a file is opened from the keyboard: focus goes into its diff. */
  const [focusNonce, setFocusNonce] = useState(0);
  const host = useContext(DiffHost);
  const rootRef = useRef<HTMLDivElement>(null);
  const [detail, setDetail] = useState<CommitDetail | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [file, setFile] = useState<string | null>(null);
  const [diff, setDiff] = useState<FileDiff | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffErr, setDiffErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  /** A stash's untracked files live in its third parent (`stash push -u`). */
  const [untracked, setUntracked] = useState<FileChange[] | null>(null);
  const seq = useRef(0);
  /** Stepping through commits with the arrow keys: only the one that stays selected is fetched. */
  const detailLoaded = useRef(false);
  const fileChange = file ? (detail?.files ?? []).concat(untracked ?? []).find((f) => f.path === file) : undefined;
  const isUntracked = (path: string | null) => !!path && !!untracked?.some((f) => f.path === path) && !detail?.files.some((f) => f.path === path);

  useEffect(() => {
    let alive = true;
    setDetail(null);
    setErr(null);
    setFile(null);
    setUntracked(null);
    const load = () => call(sessionId, { type: "commitDetail", sha }, "commitDetail")
      .then((r) => {
        if (!alive) return;
        setDetail(r.detail);
        if (stash && r.detail.parents.length >= 3)
          call(sessionId, { type: "compare", from: EMPTY_TREE, to: `${sha}^3` }, "compare")
            .then((c) => alive && setUntracked(c.files.map((f) => ({ ...f, kind: "untracked" as const }))))
            .catch(() => {});
      })
      .catch((e) => alive && setErr(toRpcError(e).message));
    // The first selection loads at once; later ones wait a moment (a stale answer is dropped by `alive`).
    const timer = detailLoaded.current ? window.setTimeout(load, 80) : undefined;
    if (timer === undefined) {
      detailLoaded.current = true;
      void load();
    }
    return () => {
      alive = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [sessionId, sha]);

  useEffect(() => {
    setDiff(null);
    if (!file) return;
    const s = ++seq.current;
    setDiffLoading(true);
    setDiffErr(null);
    const target: DiffTarget = isUntracked(file) ? { type: "range", from: EMPTY_TREE, to: `${sha}^3` } : { type: "commit", sha };
    call(sessionId, { type: "diff", target, path: file }, "diff")
      .then((r) => s === seq.current && setDiff(r.diff))
      .catch((e) => s === seq.current && setDiffErr(toRpcError(e).message))
      .finally(() => s === seq.current && setDiffLoading(false));
  }, [file, sha, sessionId, untracked]); // eslint-disable-line react-hooks/exhaustive-deps

  const revsFor = (path: string) => {
    if (isUntracked(path)) return { before: undefined, after: `${sha}^3` };
    const fc = detail?.files.find((f) => f.path === path);
    return { before: fc?.kind === "added" ? undefined : `${sha}^`, after: fc?.kind === "deleted" ? undefined : sha };
  };

  const fileMenu = (e: React.MouseEvent, path: string) => {
    const items: MenuItem[] = [];
    if (onHistory) items.push({ label: t("파일 기록"), icon: <History size={13} />, onSelect: () => onHistory(path) });
    if (onBlame && !stash) items.push({ label: t("이 커밋 기준 줄별 작성자"), icon: <FileClock size={13} />, onSelect: () => onBlame(path, sha) });
    if (items.length) items.push({ kind: "sep" });
    items.push({ label: t("경로 복사"), icon: <Copy size={13} />, onSelect: () => void navigator.clipboard.writeText(path).catch(() => {}) });
    menu.open(e, items);
  };

  /** A click on the open file closes its diff; Enter opens it and moves focus into it. */
  const pickFile = (path: string, via: "pointer" | "key" | "arrow") => {
    if (via === "pointer" && file === path) return closeDiff();
    setFile(path);
    // Enter asks the diff for focus; a click or ↑/↓ clears the request (see ChangesPanel).
    setFocusNonce((x) => (via === "key" ? x + 1 : 0));
  };
  const closeDiff = useCallback(() => {
    // Focus goes back to the file's row.
    const row = rootRef.current?.querySelector<HTMLElement>(".f.cur");
    setFile(null);
    row?.focus();
  }, []);
  const order = useMemo(() => (detail?.files ?? []).concat(untracked ?? []).map((f) => f.path), [detail, untracked]);
  const fileIndex = file ? order.indexOf(file) : -1;
  const stepFile = useCallback(
    (step: -1 | 1) => {
      const next = order[fileIndex + step];
      if (next) setFile(next);
    },
    [order, fileIndex],
  );
  useEffect(() => {
    rootRef.current?.querySelector(".f.cur")?.scrollIntoView({ block: "nearest" });
  }, [file]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(sha);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch {
      /* clipboard blocked */
    }
  };

  if (err) return <div className="panel-body"><div className="empty-state tall"><b>{t("커밋을 읽지 못했습니다")}</b><Details text={err} /></div></div>;

  const [summary, ...bodyLines] = (detail?.message ?? row?.summary ?? "").split("\n");
  const body = bodyLines.join("\n").trim();
  // Git writes "WIP on main: …" (or "On main: …" for a named stash); show the branch and the message.
  const stashTitle = stash ? /^(?:WIP on|On) ([^:]+): (.*)$/.exec(summary) : null;
  const longBody = body.length > 480 || body.split("\n").length > 12;
  const author = detail?.author ?? row?.author ?? "";
  const email = detail?.email ?? row?.email ?? "";
  const time = detail?.time ?? row?.time ?? 0;
  const totals = detail?.files.reduce((a, f) => ({ add: a.add + (f.added ?? 0), del: a.del + (f.removed ?? 0) }), { add: 0, del: 0 });

  return (
    <div className="panel-body" ref={rootRef}>
      <div className="panel-scroll">
        <div className="ci">
          {row && row.refs.length > 0 && (
            <div className="ci-refs">
              {row.refs.map((r) => (
                <RefChip key={r.kind + r.name} r={r} max={290} />
              ))}
            </div>
          )}
          <h2 className="ci-title">
            {stashTitle ? (
              <>
                <span className="ci-stash-branch">{stashTitle[1]} · </span>
                {stashTitle[2]}
              </>
            ) : (
              summary
            )}
          </h2>
          {body && (
            <>
              <p className={cx("ci-body", longBody && !expanded && "clamped")}>{reflow(body)}</p>
              {longBody && (
                <button type="button" className="link-btn ci-more" onClick={() => setExpanded(!expanded)}>
                  {expanded ? t("접기") : t("더 보기")}
                </button>
              )}
            </>
          )}
          {stashActions && (
            <div className="ci-acts">
              <Button className="xs" tip={t("적용하고 Stash는 남기기")} disabled={stashActions.offline || stashActions.bare} onClick={() => stashActions.run("apply")}>
                <ArchiveRestore size={13} />
                {t("적용")}
              </Button>
              <Button className="xs" tip={t("Pop: 적용하고 지우기")} disabled={stashActions.offline || stashActions.bare} onClick={() => stashActions.run("pop")}>
                <ArrowRightLeft size={13} />
                {t("Pop")}
              </Button>
              <Button className="xs danger-hover" disabled={stashActions.offline} onClick={() => stashActions.run("drop")}>
                <Trash2 size={13} />
                {t("지우기")}
              </Button>
            </div>
          )}
          <div className="ci-author">
            <Avatar name={author} email={email} size="lg" fetch />
            <div className="ci-who">
              <b>{author}</b>
              <span>{email}</span>
            </div>
            <div className="ci-when" data-tip={absTime(time)}>
              {time ? relTime(time) : ""}
            </div>
          </div>
          <dl className="ci-meta">
            <dt>SHA</dt>
            <dd>
              <code className="mono">{sha.slice(0, 12)}</code>
              <IconButton tip={copied ? t("복사했습니다") : t("SHA 복사")} className="sm" onClick={copy}>
                {copied ? <Check size={13} /> : <Copy size={13} />}
              </IconButton>
            </dd>
            <dt>{t("부모")}</dt>
            <dd>
              {(detail?.parents ?? row?.parents ?? []).length === 0 ? (
                <span className="dim">{t("첫 커밋")}</span>
              ) : (
                (detail?.parents ?? row?.parents ?? []).map((p, i) =>
                  // A stash's second and third parents (its index and untracked files) are
                  // internal commits that never show in the graph: label them, don't link them.
                  stash && i > 0 ? (
                    <span key={p} className="sha-plain mono" data-tip={i === 1 ? t("Stash가 스테이징 내용을 담아 둔 커밋입니다. 그래프에는 없습니다.") : t("Stash가 새 파일을 담아 둔 커밋입니다. 그래프에는 없습니다.")}>
                      {p.slice(0, 7)}
                      <span className="sha-role">{i === 1 ? t("스테이징") : t("새 파일")}</span>
                    </span>
                  ) : (
                    <button key={p} type="button" className="sha-link mono" onClick={() => onJump(p)} data-tip={stash ? t("Stash를 만든 커밋으로 이동") : t("이 커밋으로 이동")}>
                      {p.slice(0, 7)}
                    </button>
                  ),
                )
              )}
            </dd>
            {detail?.signature && detail.signature.status !== "none" && (
              <>
                <dt>{t("서명")}</dt>
                <dd>
                  <SignatureBadge sig={detail.signature} />
                </dd>
              </>
            )}
            {detail && detail.committer !== detail.author && (
              <>
                <dt>{t("커미터")}</dt>
                <dd>{detail.committer}</dd>
              </>
            )}
            <dt>{t("날짜")}</dt>
            <dd>{time ? absTime(time) : ""}</dd>
          </dl>
        </div>

        <div className="blk">
          <div className="bh">
            {t("바뀐 파일")} {detail ? detail.files.length : ""}
            {totals && (
              <span className="pm mono bh-pm">
                {totals.add > 0 && <span className="plus">+{totals.add}</span>}
                {totals.del > 0 && <span className="minus">-{totals.del}</span>}
              </span>
            )}
          </div>
          {!detail ? (
            <div className="diff-msg">
              <Spinner /> {t("불러오는 중")}
            </div>
          ) : (
            <div role="listbox" aria-label={t("바뀐 파일")}>
              {detail.files.map((f) => (
                <FileRow key={f.path} f={f} selected={file === f.path} onClick={(via) => pickFile(f.path, via)} onContextMenu={(e) => fileMenu(e, f.path)} />
              ))}
            </div>
          )}
        </div>
        {untracked && untracked.length > 0 && (
          <div className="blk">
            <div className="bh">
              {t("새 파일")} {untracked.length}
            </div>
            <div role="listbox" aria-label={t("새 파일")}>
              {untracked.map((f) => (
                <FileRow key={f.path} f={f} selected={file === f.path} onClick={(via) => pickFile(f.path, via)} onContextMenu={(e) => fileMenu(e, f.path)} />
              ))}
            </div>
          </div>
        )}
        {detail?.filesTruncated && <p className="blk-note">{t("파일이 많아 {n}개까지만 보여 줍니다", { n: fmtNum(detail.files.length) })}</p>}
        {file &&
          host &&
          createPortal(
            <Suspense fallback={null}>
              <DiffOverlay
                diff={diff}
                loading={diffLoading}
                error={diffErr}
                path={file}
                side={null}
                busy={false}
                sessionId={sessionId}
                revs={revsFor(file)}
                kind={fileChange?.kind}
                counts={fileChange ? { added: fileChange.added, removed: fileChange.removed } : undefined}
                state={
                  stash
                    ? { label: isUntracked(file) ? t("Stash · 새 파일") : "Stash", tone: "commit", tip: stash.message }
                    : { label: sha.slice(0, 7), tone: "commit", tip: summary }
                }
                nav={fileIndex >= 0 ? { index: fileIndex, total: order.length, go: stepFile } : undefined}
                focusNonce={focusNonce}
                onClose={closeDiff}
              />
            </Suspense>,
            host,
          )}
        {menu.node}
      </div>
    </div>
  );
}
