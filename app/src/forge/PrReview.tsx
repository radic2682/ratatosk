// Reviewing a pull request: the conversation, the changed files with comments on their lines, and
// the review bar. Comment bodies are untrusted markdown (rendered by Markdown, never HTML).
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ChevronDown, MessageSquare } from "lucide-react";
import { absTime, agoTime } from "../core/time";
import { parsePatch } from "../core/forgePatch";
import { t } from "../i18n";
import type { DiffLine, FileChange, FileDiff } from "../protocol";
import { DiffView, type LineNotes } from "../repo/DiffView";
import { FileRow } from "../repo/FileRow";
import { useMenu } from "../ui/Menu";
import { notify } from "../ui/notify";
import { Button, Details, Spinner } from "../ui/primitives";
import { cx } from "../ui/util";
import { forge, toForgeError, type Conversation, type ForgeError, type ForgeKind, type LineComment, type LineRef, type PrFile, type PrFiles, type PrThread, type ReviewEvent, type Verdict } from "./api";
import { Markdown } from "./Markdown";
import { errorLine } from "./util";

/** Comments waiting for "리뷰 제출" and the summary, kept while the app runs. */
interface Draft {
  pending: LineComment[];
  summary: string;
}
const drafts = new Map<string, Draft>();

export interface Review {
  conv: Conversation | null;
  convError: ForgeError | null;
  files: PrFiles | null;
  filesError: ForgeError | null;
  reload: () => void;
  reloadFiles: () => void;
  draft: Draft;
  setDraft: (d: Draft) => void;
  /** Writing is offered (not in a read-only view). */
  canWrite: boolean;
  headSha: string | null;
  comment: (body: string, at: LineRef | null, threadId: string | null) => Promise<void>;
}

/** Loads the conversation at once and the files when `wantFiles` first turns true. */
export function useReview(remoteUrl: string, number: number, headSha: string | null, canWrite: boolean, wantFiles: boolean): Review {
  const key = `${remoteUrl}#${number}`;
  const [draft, setState] = useState<Draft>(() => drafts.get(key) ?? { pending: [], summary: "" });
  const setDraft = useCallback(
    (d: Draft) => {
      drafts.set(key, d);
      setState(d);
    },
    [key],
  );
  const [conv, setConv] = useState<Conversation | null>(null);
  const [convError, setConvError] = useState<ForgeError | null>(null);
  const [files, setFiles] = useState<PrFiles | null>(null);
  const [filesError, setFilesError] = useState<ForgeError | null>(null);
  const [gen, setGen] = useState(0);
  const [filesGen, setFilesGen] = useState(0);

  useEffect(() => {
    let alive = true;
    setConvError(null);
    forge
      .prComments(remoteUrl, number)
      .then((c) => alive && setConv(c))
      .catch((e) => alive && setConvError(toForgeError(e)));
    return () => {
      alive = false;
    };
  }, [remoteUrl, number, gen]);

  const [asked, setAsked] = useState(false);
  useEffect(() => {
    if (wantFiles) setAsked(true);
  }, [wantFiles]);
  useEffect(() => {
    if (!asked) return;
    let alive = true;
    setFilesError(null);
    forge
      .prFiles(remoteUrl, number)
      .then((f) => alive && setFiles(f))
      .catch((e) => alive && setFilesError(toForgeError(e)));
    return () => {
      alive = false;
    };
  }, [asked, remoteUrl, number, filesGen]);

  const reload = useCallback(() => setGen((n) => n + 1), []);
  const reloadFiles = useCallback(() => setFilesGen((n) => n + 1), []);
  const comment = useCallback(
    async (body: string, at: LineRef | null, threadId: string | null) => {
      await forge.addPrComment({ remoteUrl, number, body, headSha, at, threadId });
      reload();
    },
    [remoteUrl, number, headSha, reload],
  );

  return { conv, convError, files, filesError, reload, reloadFiles, draft, setDraft, canWrite, headSha, comment };
}

function ErrorLine({ e }: { e: ForgeError }) {
  return (
    <div className="prr-err" role="alert">
      <span>{errorLine(e)}</span>
      {e.detail && <Details text={e.detail} />}
    </div>
  );
}

/** A comment box. Ctrl+Enter runs the main action, Esc cancels. */
function Composer({
  placeholder,
  label,
  onSubmit,
  second,
  onCancel,
  autoFocus,
}: {
  placeholder: string;
  label: string;
  onSubmit: (body: string) => void | Promise<void>;
  second?: { label: string; run: (body: string) => void | Promise<void> };
  onCancel?: () => void;
  autoFocus?: boolean;
}) {
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ForgeError | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => void (alive.current = false);
  }, []);
  const run = async (fn: (b: string) => void | Promise<void>) => {
    if (busy || !body.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await fn(body);
      if (alive.current) {
        setBody("");
        onCancel?.();
      }
    } catch (e) {
      if (alive.current) setError(toForgeError(e));
    } finally {
      if (alive.current) setBusy(false);
    }
  };
  const key = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void run(onSubmit);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      if (onCancel) onCancel();
      else {
        setBody("");
        e.currentTarget.blur();
      }
    }
  };
  return (
    <div className="prr-composer">
      <textarea className="input ta prr-ta" rows={3} aria-label={placeholder} placeholder={placeholder} value={body} autoFocus={autoFocus} onChange={(e) => setBody(e.target.value)} onKeyDown={key} />
      {error && <ErrorLine e={error} />}
      <div className="prr-composer-acts">
        {onCancel && (
          <Button variant="ghost" onClick={onCancel}>
            {t("취소")}
          </Button>
        )}
        {second && (
          <Button disabled={busy || !body.trim()} onClick={() => void run(second.run)}>
            {second.label}
          </Button>
        )}
        <Button variant="primary" disabled={busy || !body.trim()} kbd="Ctrl+Enter" onClick={() => void run(onSubmit)}>
          {busy && <Spinner size={13} />}
          {label}
        </Button>
      </div>
    </div>
  );
}

const verdictLabel = (v: Verdict) => (v === "approved" ? t("승인됨") : v === "changesRequested" ? t("수정 요청") : t("리뷰"));

function CommentItem({ author, createdAt, body, verdict, chips, onOpenUrl }: { author: string; createdAt: string | null; body: string; verdict?: Verdict | null; chips?: ReactNode; onOpenUrl: (u: string) => void }) {
  const at = createdAt ? Date.parse(createdAt) / 1000 : NaN;
  return (
    <div className="prr-c">
      <div className="prr-c-hd">
        <b>{author || "?"}</b>
        {Number.isFinite(at) && <span data-tip={absTime(at)}>{agoTime(at)}</span>}
        {verdict && <span className={cx("prr-chip", verdict)}>{verdictLabel(verdict)}</span>}
        {chips}
      </div>
      {body.trim() && <Markdown source={body} onLink={onOpenUrl} />}
    </div>
  );
}

/** Where a comment on an existing thread's line goes (Gitea has no reply call). */
const threadLine = (th: PrThread): LineRef | null =>
  th.path && th.line ? { path: th.path, oldPath: th.oldPath, oldLine: th.side === "old" ? th.line : null, newLine: th.side === "new" ? th.line : null } : null;

function Thread({ th, kind, review, onOpenUrl, head }: { th: PrThread; kind: ForgeKind | null; review: Review; onOpenUrl: (u: string) => void; head?: ReactNode }) {
  const [replying, setReplying] = useState(false);
  return (
    <div className="prr-thread">
      {head}
      {th.comments.map((c, i) => (
        <CommentItem
          key={c.id}
          author={c.author}
          createdAt={c.createdAt}
          body={c.body}
          verdict={c.verdict}
          onOpenUrl={onOpenUrl}
          chips={
            i === 0 && (th.resolved || th.outdated) ? (
              <>
                {th.resolved && <span className="prr-chip">{t("해결됨")}</span>}
                {th.outdated && <span className="prr-chip">{t("이전 버전")}</span>}
              </>
            ) : undefined
          }
        />
      ))}
      {review.canWrite &&
        th.canReply &&
        (replying ? (
          <Composer
            autoFocus
            placeholder={t("답글")}
            label={t("답글 달기")}
            onSubmit={(b) => review.comment(b, kind === "gitea" ? threadLine(th) : null, th.id)}
            onCancel={() => setReplying(false)}
          />
        ) : (
          <button type="button" className="link-btn inline prr-reply" onClick={() => setReplying(true)}>
            {t("답글")}
          </button>
        ))}
    </div>
  );
}

const lineLabel = (path: string, line: number | null) => (line ? t("{path} {n}번째 줄", { path, n: line }) : path);

export function ConversationList({ kind, review, onOpenUrl, onShowLine }: { kind: ForgeKind | null; review: Review; onOpenUrl: (u: string) => void; onShowLine: (path: string) => void }) {
  const { conv, convError } = review;
  return (
    <section className="prr-conv" aria-label={t("대화")}>
      {convError ? (
        <>
          <ErrorLine e={convError} />
          <Button onClick={review.reload}>{t("다시 시도")}</Button>
        </>
      ) : !conv ? (
        <div className="diff-msg">
          <Spinner /> {t("불러오는 중")}
        </div>
      ) : conv.threads.length === 0 ? (
        <p className="dim">{t("아직 댓글이 없습니다.")}</p>
      ) : (
        conv.threads.map((th) => (
          <Thread
            key={th.id}
            th={th}
            kind={kind}
            review={review}
            onOpenUrl={onOpenUrl}
            head={
              th.path ? (
                <button type="button" className="prr-where" onClick={() => onShowLine(th.path!)}>
                  {lineLabel(th.path, th.line)}
                </button>
              ) : undefined
            }
          />
        ))
      )}
      {conv?.truncated && <p className="dim">{t("댓글이 많아 일부만 보여 줍니다.")}</p>}
      {review.canWrite && <Composer placeholder={t("댓글을 쓰세요. Markdown을 쓸 수 있습니다.")} label={t("댓글 달기")} onSubmit={(b) => review.comment(b, null, null)} />}
    </section>
  );
}

// ───────────── changed files ─────────────

const lineKey = (side: "old" | "new", n: number) => `${side}:${n}`;
const refKey = (r: LineRef) => (r.newLine !== null ? lineKey("new", r.newLine) : lineKey("old", r.oldLine!));
const lineKeys = (l: DiffLine) => [l.kind !== "remove" && l.newNo !== null ? lineKey("new", l.newNo) : null, l.kind !== "add" && l.oldNo !== null ? lineKey("old", l.oldNo) : null].filter((k): k is string => !!k);
const refOf = (f: PrFile, l: DiffLine): LineRef => ({ path: f.path, oldPath: f.oldPath, oldLine: l.kind === "add" ? null : l.oldNo, newLine: l.kind === "remove" ? null : l.newNo });
/** The key the composer of a line is remembered by. */
const composerKey = (r: LineRef) => `${r.path}|${refKey(r)}`;

export function FilesPane({ kind, review, path, onPath, onOpenUrl }: { kind: ForgeKind | null; review: Review; path: string | null; onPath: (p: string) => void; onOpenUrl: (u: string) => void }) {
  const { files, filesError, conv, draft, setDraft, canWrite } = review;
  const menu = useMenu();
  const [writing, setWriting] = useState<string | null>(null);
  const file = files?.files.find((f) => f.path === path) ?? files?.files[0] ?? null;
  const diff: FileDiff | null = useMemo(
    () => (file ? { path: file.path, oldPath: file.oldPath, binary: file.binary, truncated: false, hunks: file.patch ? parsePatch(file.patch) : [] } : null),
    [file],
  );
  const shownKeys = useMemo(() => new Set(diff?.hunks.flatMap((h) => h.lines.flatMap(lineKeys)) ?? []), [diff]);
  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const th of conv?.threads ?? []) if (th.path) m.set(th.path, (m.get(th.path) ?? 0) + th.comments.length);
    for (const p of draft.pending) m.set(p.path, (m.get(p.path) ?? 0) + 1);
    return m;
  }, [conv, draft.pending]);

  if (filesError)
    return (
      <div className="empty-state tall">
        <b>{t("바뀐 파일을 불러오지 못했습니다")}</b>
        <span className="dim">{errorLine(filesError)}</span>
        {filesError.detail && <Details text={filesError.detail} />}
        <Button onClick={review.reloadFiles}>{t("다시 시도")}</Button>
      </div>
    );
  if (!files)
    return (
      <div className="empty-state tall">
        <Spinner size={18} />
      </div>
    );
  if (!file || !diff)
    return (
      <div className="empty-state tall">
        <b>{t("바뀐 파일이 없습니다")}</b>
      </div>
    );

  const threads = (conv?.threads ?? []).filter((th) => th.path === file.path);
  const onLine = (th: PrThread) => (!th.outdated && th.line ? lineKey(th.side, th.line) : null);
  const mine = draft.pending.map((c, i) => ({ c, i })).filter((x) => x.c.path === file.path);
  const unplacedThreads = threads.filter((th) => !shownKeys.has(onLine(th) ?? ""));
  const unplacedPending = mine.filter((x) => !shownKeys.has(refKey(x.c)));

  const pendingItem = ({ c, i }: { c: LineComment; i: number }) => (
    <div className="prr-thread pending" key={`p${i}`}>
      <CommentItem author={t("내 댓글")} createdAt={null} body={c.body} onOpenUrl={onOpenUrl} chips={<span className="prr-chip pending">{t("대기 중")}</span>} />
      <button type="button" className="link-btn inline prr-reply" onClick={() => setDraft({ ...draft, pending: draft.pending.filter((_, j) => j !== i) })}>
        {t("버리기")}
      </button>
    </div>
  );
  const composer = (at: LineRef) => {
    const later = (body: string) => setDraft({ ...draft, pending: [...draft.pending, { ...at, body }] });
    const now = (body: string) => review.comment(body, at, null);
    const queued = draft.pending.length > 0;
    return (
      <div className="prr-thread">
        <Composer
          autoFocus
          placeholder={t("이 줄에 댓글")}
          label={queued ? t("리뷰에 추가") : t("댓글 달기")}
          onSubmit={queued ? later : now}
          second={queued ? { label: t("바로 댓글 달기"), run: now } : { label: t("리뷰에 추가"), run: later }}
          onCancel={() => setWriting(null)}
        />
      </div>
    );
  };
  const startAt = (l: DiffLine) => setWriting(composerKey(refOf(file, l)));
  const notes: LineNotes = {
    after: (l) => {
      const keys = lineKeys(l);
      const here = threads.filter((th) => keys.includes(onLine(th) ?? ""));
      const queued = mine.filter((x) => keys.includes(refKey(x.c)));
      const at = refOf(file, l);
      const open = canWrite && l.kind !== "noNewline" && writing === composerKey(at);
      if (!here.length && !queued.length && !open) return null;
      return (
        <div className="prr-note">
          {here.map((th) => (
            <Thread key={th.id} th={th} kind={kind} review={review} onOpenUrl={onOpenUrl} />
          ))}
          {queued.map(pendingItem)}
          {open && composer(at)}
        </div>
      );
    },
    add:
      canWrite && review.headSha
        ? {
            label: t("이 줄에 댓글"),
            run: startAt,
            menu: (e, l) => menu.open(e, [{ label: t("이 줄에 댓글"), icon: <MessageSquare size={13} />, onSelect: () => startAt(l) }]),
          }
        : undefined,
  };

  const rows: FileChange[] = files.files.map((f) => ({ path: f.path, oldPath: f.oldPath, kind: f.status, added: f.binary ? null : f.additions, removed: f.binary ? null : f.deletions }));
  return (
    <div className="sv-body prr-files">
      <div className="sv-list">
        <div className="blk" role="listbox" aria-label={t("바뀐 파일")}>
          <div className="bh">{t("바뀐 파일 {n}개", { n: files.files.length })}</div>
          {rows.map((f) => (
            <FileRow
              key={f.path}
              f={f}
              selected={file.path === f.path}
              onClick={() => {
                setWriting(null);
                onPath(f.path);
              }}
              marker={
                counts.get(f.path) ? (
                  <span className="prr-count" aria-label={t("댓글 {n}개", { n: counts.get(f.path)! })}>
                    <MessageSquare size={12} />
                    {counts.get(f.path)}
                  </span>
                ) : undefined
              }
            />
          ))}
          {files.truncated && <p className="blk-note">{t("파일이 많아 앞부분만 보여 줍니다")}</p>}
        </div>
      </div>
      <div className="sv-diff">
        {(unplacedThreads.length > 0 || unplacedPending.length > 0) && (
          <div className="prr-unplaced">
            <p className="dim">{t("지금 바뀐 내용에 없는 줄의 댓글")}</p>
            {unplacedThreads.map((th) => (
              <Thread key={th.id} th={th} kind={kind} review={review} onOpenUrl={onOpenUrl} head={<span className="prr-where">{lineLabel(th.path!, th.line)}</span>} />
            ))}
            {unplacedPending.map(pendingItem)}
          </div>
        )}
        {!file.patch && !file.binary && file.status !== "renamed" && file.additions + file.deletions > 0 ? (
          <div className="diff-msg">{t("파일이 커서 바뀐 내용을 보여 줄 수 없습니다. 브라우저에서 확인하세요.")}</div>
        ) : (
          <DiffView key={file.path} diff={diff} loading={false} error={null} path={file.path} side={null} busy={false} kind={file.status} notes={notes} />
        )}
      </div>
      {menu.node}
    </div>
  );
}

// ───────────── review bar ─────────────

export function ReviewMenu({ kind, review, remoteUrl, number, onDone }: { kind: ForgeKind | null; review: Review; remoteUrl: string; number: number; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [event, setEvent] = useState<ReviewEvent>("comment");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ForgeError | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const { draft, setDraft, headSha } = review;
  const n = draft.pending.length;
  const hasSummary = !!draft.summary.trim();
  const ready = !!headSha && (event === "approve" || hasSummary || (event === "comment" && n > 0));

  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    // Capture: the view behind must not take this Esc as "close".
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    };
    window.addEventListener("mousedown", down);
    window.addEventListener("keydown", key, true);
    return () => {
      window.removeEventListener("mousedown", down);
      window.removeEventListener("keydown", key, true);
    };
  }, [open]);

  const submit = async () => {
    if (!ready || busy || !headSha) return;
    setBusy(true);
    setError(null);
    try {
      const r = await forge.submitReview({ remoteUrl, number, event, body: draft.summary, headSha, comments: draft.pending });
      setDraft({ pending: draft.pending.slice(r.posted), summary: r.bodyPosted ? "" : draft.summary });
      if (r.failed) setError(r.failed);
      else {
        setOpen(false);
        notify(t("리뷰를 제출했습니다"));
      }
      onDone();
    } catch (e) {
      setError(toForgeError(e));
    } finally {
      setBusy(false);
    }
  };

  const options: { id: ReviewEvent; label: string; hint: string }[] = [
    { id: "comment", label: t("댓글만"), hint: t("승인 여부 없이 의견을 남깁니다.") },
    { id: "approve", label: t("승인하기"), hint: t("변경을 받아들여도 된다고 알립니다.") },
    {
      id: "requestChanges",
      label: t("변경 요청하기"),
      hint: kind === "gitlab" ? t("GitLab에는 이 기능의 API가 없어 댓글을 올리고 내 승인을 거둡니다.") : t("고친 뒤에 받아야 한다고 알립니다."),
    },
  ];

  return (
    <div className="prr-menu" ref={box}>
      <Button variant="primary" aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen((v) => !v)}>
        {t("리뷰 제출")}
        {n > 0 && <span className="prr-badge">{n}</span>}
        <ChevronDown size={13} />
      </Button>
      {open && (
        <div className="prr-pop" role="dialog" aria-label={t("리뷰 제출")}>
          <textarea
            className="input ta prr-ta"
            rows={4}
            autoFocus
            aria-label={t("요약")}
            placeholder={event === "requestChanges" ? t("요약을 쓰세요.") : t("요약 (선택)")}
            value={draft.summary}
            onChange={(e) => setDraft({ ...draft, summary: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void submit();
              }
            }}
          />
          <div className="prr-opts" role="radiogroup" aria-label={t("리뷰 종류")}>
            {options.map((o) => (
              <label key={o.id} className={cx("prr-opt", event === o.id && "on")}>
                <input type="radio" name="prr-event" checked={event === o.id} onChange={() => setEvent(o.id)} />
                <span>
                  <b>{o.label}</b>
                  <small>{o.hint}</small>
                </span>
              </label>
            ))}
          </div>
          {n > 0 && (
            <div className="prr-pending-n">
              <span>{t("대기 중인 줄 댓글 {n}개", { n })}</span>
              <button type="button" className="link-btn inline" onClick={() => setDraft({ ...draft, pending: [] })}>
                {t("모두 버리기")}
              </button>
            </div>
          )}
          {error && <ErrorLine e={error} />}
          <div className="prr-composer-acts">
            <Button variant="ghost" onClick={() => setOpen(false)}>
              {t("취소")}
            </Button>
            <Button variant="primary" disabled={!ready || busy} kbd="Ctrl+Enter" onClick={() => void submit()}>
              {busy && <Spinner size={13} />}
              {t("제출")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
