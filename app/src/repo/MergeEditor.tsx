// Three-way merge editor (lazy chunk): base / ours / theirs from the index stages (:1/:2/:3),
// a result pane with a choice per conflict, saved with WriteFile { stage: true }.
// File contents are remote text: rendered as text only.
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronUp, GitMerge, Pencil, RotateCcw, X } from "lucide-react";
import { call, toRpcError } from "../bridge";
import { opFilePaths, sideNames, type OpFiles, type OpHead, type SideNames } from "../core/conflict";
import { base64Utf8, conflictCount, merge3, mergedText, resolvedLines, splitText, unresolvedCount, utf8Base64, type Choice, type Chunk } from "../core/merge";
import { t } from "../i18n";
import { useMenu } from "../ui/Menu";
import { Button, Details, IconButton, Spinner } from "../ui/primitives";
import { cx } from "../ui/util";

type Conflict = Extract<Chunk, { kind: "conflict" }>;
const MAX = 2 * 1024 * 1024;

/** A version the editor can't hold without changing it: saving would damage the file. */
class Refused extends Error {}

async function stage(sessionId: string, rev: ":1" | ":2" | ":3", path: string): Promise<string | null> {
  let r;
  try {
    r = await call(sessionId, { type: "blob", rev, path, maxBytes: MAX, raw: true }, "blob");
  } catch (e) {
    if (toRpcError(e).code === "notFound") return null;
    throw e;
  }
  if (r.truncated) throw new Refused(t("2MB가 넘는 파일은 병합 편집기에서 풀 수 없습니다."));
  try {
    return base64Utf8(r.data);
  } catch {
    throw new Refused(t("UTF-8이 아닌 파일은 병합 편집기에서 풀 수 없습니다."));
  }
}

/** One of git's own files while an operation runs; null when it isn't there (or can't be read). */
async function gitFile(sessionId: string, paths: string[] = []): Promise<string | null> {
  for (const path of paths) {
    try {
      return base64Utf8((await call(sessionId, { type: "blob", rev: null, path, maxBytes: 64 * 1024 }, "blob")).data);
    } catch {
      /* try the next place */
    }
  }
  return null;
}

/** One side's whole file, conflict regions tinted, the current one ringed. */
function SidePane({ title, sub, lines, ranges, cur, side }: { title: string; sub: string | null | undefined; lines: string[]; ranges: { start: number; len: number }[]; cur: number; side: "base" | "ours" | "theirs" }) {
  const mark = new Map<number, number>();
  ranges.forEach((r, i) => {
    for (let k = 0; k < Math.max(1, r.len); k++) mark.set(r.start + k, i);
  });
  const starts = new Map(ranges.map((r, i) => [r.start, i]));
  return (
    <div className={cx("me-pane", side)}>
      <div className="me-h">
        <b>{title}</b>
        {sub && (
          <span className="me-of ellipsis" data-tip={sub}>
            · <span className="mono">{sub}</span>
          </span>
        )}
      </div>
      <div className="me-code selectable" data-side={side}>
        {lines.map((l, i) => {
          const c = mark.get(i);
          return (
            <div key={i} className={cx("me-l", c !== undefined && "c", c === cur && "cur")} data-c={starts.get(i)}>
              <span className="me-n">{i + 1}</span>
              <span className="me-t">{l || " "}</span>
            </div>
          );
        })}
        {/* A conflict that is empty on this side still gets an anchor. */}
        {ranges.map((r, i) => (r.len === 0 && r.start >= lines.length ? <div key={`e${i}`} className={cx("me-l c empty", i === cur && "cur")} data-c={i} /> : null))}
      </div>
    </div>
  );
}

export function MergeEditor({
  sessionId,
  path,
  head,
  onSave,
  onResolve,
  onClose,
}: {
  sessionId: string;
  path: string;
  /** What is checked out and which operation is running, to name the sides. */
  head: OpHead;
  onSave: (contentBase64: string) => Promise<boolean>;
  /** Takes one side whole: the way out when the editor can't open the file. */
  onResolve: (side: "ours" | "theirs") => void;
  onClose: () => void;
}) {
  const [state, setState] = useState<{ base: string[]; ours: string[]; theirs: string[]; eol: "\n" | "\r\n"; finalEol: boolean } | null>(null);
  const [err, setErr] = useState<{ text: string; detail?: string; resolve?: boolean } | null>(null);
  const [names, setNames] = useState<SideNames | null>(null);
  const [chunks, setChunks] = useState<Chunk[]>([]);
  const [cur, setCur] = useState(0);
  const [saving, setSaving] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const menu = useMenu();

  useEffect(() => {
    let alive = true;
    Promise.all([stage(sessionId, ":1", path), stage(sessionId, ":2", path), stage(sessionId, ":3", path)])
      .then(([b, o, th]) => {
        if (!alive) return;
        if (o === null || th === null) {
          setErr({ text: t("한쪽에서 파일을 지워 병합 편집기를 쓸 수 없습니다. 우리 것이나 상대 것으로 해결하세요."), resolve: true });
          return;
        }
        const so = splitText(o);
        const s = { base: splitText(b ?? "").lines, ours: so.lines, theirs: splitText(th).lines, eol: so.eol, finalEol: so.finalEol };
        setState(s);
        setChunks(merge3(s.base, s.ours, s.theirs));
      })
      .catch(
        (e) =>
          alive &&
          setErr(
            e instanceof Refused
              ? { text: `${e.message} ${t("우리 것이나 상대 것을 고르거나, 다른 편집기에서 고친 뒤 스테이징하세요.")}`, resolve: true }
              : { text: t("충돌한 파일의 세 버전을 읽지 못했습니다."), detail: toRpcError(e).message },
          ),
      );
    return () => {
      alive = false;
    };
  }, [sessionId, path]);

  // Which branch or commit each side is. The protocol has no field for it, so read git's own files.
  useEffect(() => {
    let alive = true;
    const paths = opFilePaths(head.operation);
    const keys = Object.keys(paths) as (keyof OpFiles)[];
    void Promise.all(keys.map((k) => gitFile(sessionId, paths[k]))).then((texts) => {
      if (alive) setNames(sideNames(head, { head: null, ...Object.fromEntries(keys.map((k, i) => [k, texts[i]])) }));
    });
    return () => {
      alive = false;
    };
  }, [sessionId, head.operation, head.branch, head.headSha]); // eslint-disable-line react-hooks/exhaustive-deps

  // Esc closes (menus first); stays above the app's own shortcuts.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || document.querySelector(".ctx-menu")) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (e.altKey && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        e.preventDefault();
        go(e.key === "ArrowDown" ? 1 : -1);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  });

  const conflicts = useMemo(() => chunks.filter((c): c is Conflict => c.kind === "conflict"), [chunks]);
  const total = conflictCount(chunks);
  const left = unresolvedCount(chunks);
  const text = state ? mergedText(chunks, state.eol, state.finalEol) : null;

  const scrollTo = (i: number) => {
    requestAnimationFrame(() => {
      bodyRef.current?.querySelectorAll<HTMLElement>(`[data-c="${i}"]`).forEach((el) => el.scrollIntoView({ block: "center", behavior: "smooth" }));
    });
  };
  // The side panes follow the conflict being worked on.
  useEffect(() => {
    requestAnimationFrame(() => bodyRef.current?.querySelectorAll<HTMLElement>(`.me-sides [data-c="${cur}"]`).forEach((el) => el.scrollIntoView({ block: "center", behavior: "smooth" })));
  }, [cur, state]);

  const go = (dir: 1 | -1) => {
    if (!total) return;
    // Next unresolved one first, else just the neighbour.
    const order = Array.from({ length: total }, (_, k) => (cur + dir * (k + 1) + total * 2) % total);
    const next = order.find((i) => resolvedLines(conflicts[i]) === null) ?? order[0];
    setCur(next);
    scrollTo(next);
  };

  const choose = (i: number, choice: Choice | null) => {
    setChunks((cs) => {
      let k = -1;
      return cs.map((c) => {
        if (c.kind !== "conflict") return c;
        k++;
        if (k !== i) return c;
        return { ...c, choice, custom: choice === "custom" ? c.custom ?? resolvedLines({ ...c, choice: c.choice ?? "ours" })!.join("\n") : c.custom };
      });
    });
    setCur(i);
  };
  const editCustom = (i: number, value: string) =>
    setChunks((cs) => {
      let k = -1;
      return cs.map((c) => (c.kind === "conflict" && ++k === i ? { ...c, custom: value } : c));
    });

  const save = async () => {
    if (text === null) return;
    setSaving(true);
    const ok = await onSave(utf8Base64(text));
    setSaving(false);
    if (ok) onClose();
  };

  const ranges = (side: "b" | "o" | "t") => conflicts.map((c) => ({ start: c.at[side], len: (side === "b" ? c.base : side === "o" ? c.ours : c.theirs).length }));

  let ci = -1;
  return createPortal(
    <div className="scrim me-scrim">
      <div className="dialog merge-ed" role="dialog" aria-modal="true" aria-label={t("병합 편집기")}>
        <div className="me-head">
          <GitMerge size={16} className="accent-ic" />
          <h2>{t("병합 편집기")}</h2>
          <span className="me-path mono" data-tip={path}>
            {path}
          </span>
          <span className="flex1" />
          {state && (
            <span className={cx("me-left", left === 0 && "done")} role="status">
              {left === 0 ? t("충돌을 모두 골랐습니다") : t("충돌 {n}개 남음", { n: left })}
            </span>
          )}
          <div className="grpb">
            <IconButton tip={t("이전 충돌")} kbd="Alt ↑" disabled={!total} onClick={() => go(-1)}>
              <ChevronUp size={15} />
            </IconButton>
            <IconButton tip={t("다음 충돌")} kbd="Alt ↓" disabled={!total} onClick={() => go(1)}>
              <ChevronDown size={15} />
            </IconButton>
          </div>
          <IconButton tip={t("닫기")} kbd="Esc" onClick={onClose}>
            <X size={16} />
          </IconButton>
        </div>

        {err ? (
          <div className="me-err">
            <p className="err-sentence">{err.text}</p>
            {err.detail && <Details text={err.detail} />}
          </div>
        ) : !state ? (
          <div className="me-err">
            <Spinner />
          </div>
        ) : (
          <div className="me-body" ref={bodyRef}>
            <div className="me-sides">
              <SidePane title={t("기준")} sub={names?.base} lines={state.base} ranges={ranges("b")} cur={cur} side="base" />
              <SidePane title={t("우리 것")} sub={names?.ours} lines={state.ours} ranges={ranges("o")} cur={cur} side="ours" />
              <SidePane title={t("상대 것")} sub={names?.theirs} lines={state.theirs} ranges={ranges("t")} cur={cur} side="theirs" />
            </div>
            <div className="me-result">
              <div className="me-h">
                <b>{t("결과")}</b>
                <span>{t("충돌마다 어느 쪽을 쓸지 고르세요. 나머지는 자동으로 합쳤습니다.")}</span>
              </div>
              <div className="me-code">
                {chunks.map((c, k) => {
                  if (c.kind !== "conflict")
                    return c.lines.map((l, j) => (
                      <div key={`${k}-${j}`} className={cx("me-l", c.kind === "auto" && "auto")}>
                        <span className="me-t">{l || " "}</span>
                      </div>
                    ));
                  const i = ++ci;
                  const r = resolvedLines(c);
                  return (
                    <div key={k} className={cx("me-block", i === cur && "cur", r !== null && "done")} data-c={i} onClick={() => setCur(i)}>
                      <div className="me-bar">
                        <span className="me-num">{t("충돌 {n}", { n: i + 1 })}</span>
                        {c.choice === null ? (
                          <>
                            <button type="button" className="mini-btn" onClick={() => choose(i, "ours")}>
                              {t("우리 것")}
                            </button>
                            <button type="button" className="mini-btn" onClick={() => choose(i, "theirs")}>
                              {t("상대 것")}
                            </button>
                            <button
                              type="button"
                              className="mini-btn"
                              aria-haspopup="menu"
                              onClick={(e) =>
                                menu.openAt(e.currentTarget, [
                                  { label: t("우리 것 먼저"), onSelect: () => choose(i, "oursFirst") },
                                  { label: t("상대 것 먼저"), onSelect: () => choose(i, "theirsFirst") },
                                ])
                              }
                            >
                              {t("둘 다")}
                              <ChevronDown size={11} />
                            </button>
                            <button type="button" className="mini-btn" onClick={() => choose(i, "custom")}>
                              <Pencil size={11} />
                              {t("직접 편집")}
                            </button>
                          </>
                        ) : (
                          <>
                            <span className="me-chosen">
                              {c.choice === "ours" ? t("우리 것") : c.choice === "theirs" ? t("상대 것") : c.choice === "oursFirst" ? t("둘 다, 우리 것 먼저") : c.choice === "theirsFirst" ? t("둘 다, 상대 것 먼저") : t("직접 편집")}
                            </span>
                            <button type="button" className="link-btn" onClick={() => choose(i, null)}>
                              <RotateCcw size={11} />
                              {t("다시 고르기")}
                            </button>
                          </>
                        )}
                      </div>
                      {c.choice === "custom" ? (
                        <textarea
                          className="input me-edit mono"
                          value={c.custom ?? ""}
                          spellCheck={false}
                          aria-label={t("충돌 {n} 직접 편집", { n: i + 1 })}
                          rows={Math.min(14, Math.max(4, (c.custom ?? "").split("\n").length + 1))}
                          onChange={(e) => editCustom(i, e.target.value)}
                        />
                      ) : r !== null ? (
                        r.map((l, j) => (
                          <div key={j} className="me-l">
                            <span className="me-t">{l || " "}</span>
                          </div>
                        ))
                      ) : (
                        <div className="me-pick">
                          <div className="me-side ours">
                            {c.ours.length ? c.ours.map((l, j) => <div key={j} className="me-t">{l || " "}</div>) : <span className="dim">{t("(비어 있음)")}</span>}
                          </div>
                          <div className="me-side theirs">
                            {c.theirs.length ? c.theirs.map((l, j) => <div key={j} className="me-t">{l || " "}</div>) : <span className="dim">{t("(비어 있음)")}</span>}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        )}

        <div className="dialog-foot">
          <Button onClick={onClose}>{err ? t("닫기") : t("취소")}</Button>
          {err?.resolve && (
            <>
              <Button onClick={() => onResolve("ours")}>{t("우리 것으로 해결")}</Button>
              <Button onClick={() => onResolve("theirs")}>{t("상대 것으로 해결")}</Button>
            </>
          )}
          {!err && (
            <span className="tip-wrap" data-tip={text === null && state ? t("충돌 {n}개를 먼저 고르세요", { n: left }) : undefined}>
              <Button variant="primary" disabled={text === null || saving} onClick={() => void save()}>
                {saving && <Spinner />}
                {t("저장하고 스테이징")}
              </Button>
            </span>
          )}
        </div>
      </div>
      {menu.node}
    </div>,
    document.body,
  );
}
