// 커밋 정리 (interactive rebase): reorder, reword, squash, fixup or drop the commits of
// RebasePlan, then run RebaseInteractive. Conflicts hand over to the operation banner.
import { useEffect, useMemo, useRef, useState } from "react";
import { CircleAlert, GitMerge, GripVertical, ListOrdered, RotateCw } from "lucide-react";
import { call, toRpcError } from "../bridge";
import { canMove, planIssues, planResultCount, planRows, type PlanRow } from "../core/rebase";
import { relTime } from "../core/time";
import { t } from "../i18n";
import type { RebaseAction, RpcError } from "../protocol";
import { Button, Checkbox, Details, Modal, Spinner } from "../ui/primitives";
import { Select, type SelectOption } from "../ui/Select";
import { cx } from "../ui/util";

export function RebaseDialog({
  sessionId,
  onto,
  ontoLabel,
  start,
  onClose,
}: {
  sessionId: string;
  /** Branch name or commit id the rewritten commits will sit on. */
  onto: string;
  ontoLabel: string;
  /** Runs the rebase (RepoView's run with progress); resolves with the error, or null on success. */
  start: (onto: string, steps: PlanRow[], keepMerges: boolean) => Promise<RpcError | null>;
  onClose: () => void;
}) {
  const [rows, setRows] = useState<PlanRow[] | null>(null);
  const [branch, setBranch] = useState("");
  const [loadError, setLoadError] = useState<RpcError | null>(null);
  const [runError, setRunError] = useState<RpcError | null>(null);
  const [running, setRunning] = useState(false);
  const [drag, setDrag] = useState<{ from: number; over: number } | null>(null);
  const [nonce, setNonce] = useState(0);
  /** --rebase-merges: merge commits stay as fixed rows; commits move only within their segment. */
  const [keepMerges, setKeepMerges] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let alive = true;
    setRows(null);
    setLoadError(null);
    call(sessionId, { type: "rebasePlan", onto, keepMerges }, "rebasePlan")
      .then((p) => {
        if (!alive) return;
        setBranch(p.branch);
        setRows(keepMerges ? planRows(p.commits, p.lines) : p.commits.map((c) => ({ ...c, action: "pick" as RebaseAction, message: "" })));
      })
      .catch((e) => alive && setLoadError(toRpcError(e)));
    return () => {
      alive = false;
    };
  }, [sessionId, onto, nonce, keepMerges]);

  const actions: SelectOption<RebaseAction>[] = [
    { value: "pick", label: t("그대로 두기"), hint: "pick" },
    { value: "reword", label: t("메시지 고치기"), hint: "reword" },
    { value: "squash", label: t("앞 커밋에 합치기"), hint: t("squash: 메시지도 합칩니다") },
    { value: "fixup", label: t("앞 커밋에 흡수"), hint: t("fixup: 앞 커밋의 메시지만 남깁니다") },
    { value: "drop", label: t("빼기"), hint: "drop" },
  ];

  const issues = useMemo(() => (rows ? planIssues(rows) : []), [rows]);
  const update = (i: number, patch: Partial<PlanRow>) =>
    setRows((rs) => rs && rs.map((r, k) => (k === i ? { ...r, ...patch, message: patch.action && patch.action !== r.action && patch.action === "reword" && !r.message ? r.summary : patch.message ?? r.message } : r)));
  const move = (from: number, to: number) =>
    setRows((rs) => {
      if (!rs || !canMove(rs, from, to)) return rs;
      const next = rs.slice();
      const [it] = next.splice(from, 1);
      next.splice(to, 0, it);
      return next;
    });

  const submit = async () => {
    if (!rows || issues.length || running) return;
    setRunning(true);
    setRunError(null);
    const err = await start(onto, rows, keepMerges);
    setRunning(false);
    if (!err) onClose();
    else setRunError(err);
  };

  const result = rows ? planResultCount(rows) : 0;
  const planMoved = runError?.code === "conflict";

  return (
    <Modal
      title={t("커밋 정리")}
      icon={<ListOrdered size={18} className="accent-ic" />}
      onClose={running ? () => {} : onClose}
      width={680}
      footer={
        <>
          {rows && rows.length > 0 && (
            <span className="rb-count">
              {t("커밋 {n}개", { n: rows.length })} → <b>{t("{m}개", { m: result })}</b>
            </span>
          )}
          <span className="flex1" />
          <Button onClick={onClose} disabled={running}>
            {t("취소")}
          </Button>
          <Button variant="primary" disabled={!rows || rows.length === 0 || issues.length > 0 || running} onClick={() => void submit()}>
            {running && <Spinner />}
            {t("시작")}
          </Button>
        </>
      }
    >
      <p className="dialog-text">
        {t("{branch}의 커밋을 {onto} 위에 다시 쌓습니다. 위에서부터 차례로 적용하고, 커밋 SHA가 바뀝니다.", { branch: branch || "HEAD", onto: ontoLabel })}
      </p>
      <div className="rb-opts">
        <Checkbox checked={keepMerges} onChange={setKeepMerges} disabled={running} label={t("Merge 커밋 유지")} />
        <span className="field-hint">{t("Merge 커밋을 그대로 다시 만듭니다. 커밋은 같은 구간 안에서만 옮길 수 있습니다.")}</span>
      </div>
      {loadError ? (
        <div className="alert error slim" role="alert">
          <CircleAlert size={15} />
          <div>
            <b>{t("정리할 커밋을 불러오지 못했습니다.")}</b>
            <span className="dim">
              {/detached/i.test(loadError.message)
                ? t("분리된 HEAD에서는 쓸 수 없습니다. 먼저 브랜치로 전환하세요.")
                : /merge/i.test(loadError.message) && !keepMerges
                  ? t("범위에 Merge 커밋이 있습니다. Merge 커밋 유지를 켜고 다시 시도하세요.")
                  : /clean|work tree|uncommitted|changes/i.test(loadError.message)
                  ? t("작업 중인 변경이 있으면 Merge 커밋을 유지할 수 없습니다. 먼저 커밋하거나 Stash하세요.")
                  : t("잠시 뒤 다시 시도하세요.")}
            </span>
            <Details text={loadError.message} />
          </div>
        </div>
      ) : rows === null ? (
        <div className="rb-loading">
          <Spinner /> {t("불러오는 중")}
        </div>
      ) : rows.length === 0 ? (
        <div className="empty-state">
          <b>{t("정리할 커밋이 없습니다")}</b>
          <span className="dim">{t("{onto} 뒤에 이 브랜치만의 커밋이 없습니다.", { onto: ontoLabel })}</span>
        </div>
      ) : (
        <div className="rb-list" ref={listRef} role="list" aria-label={t("커밋 순서")}>
          {rows.map((r, i) => {
            const meld = r.action === "squash" || r.action === "fixup";
            // A new segment starts after a merge or a label/reset line: draw a separator.
            const newSeg = keepMerges && i > 0 && r.segment !== rows[i - 1].segment;
            if (r.merge)
              return (
                <div key={r.sha} role="listitem" className={cx("rb-row merge", newSeg && "rb-seg")}>
                  <div className="rb-line">
                    <span className="rb-grip fixed" aria-hidden="true">
                      <GitMerge size={13} />
                    </span>
                    <span className="rb-fixed">{t("그대로 다시 Merge")}</span>
                    <span className="rb-sha mono">{r.short}</span>
                    <span className="rb-sum">{r.summary}</span>
                    <span className="rb-meta">
                      {r.author} · {relTime(r.time)}
                    </span>
                  </div>
                </div>
              );
            return (
              <div
                key={r.sha}
                role="listitem"
                className={cx("rb-row", r.action, newSeg && "rb-seg", drag?.over === i && drag.from !== i && canMove(rows, drag.from, i) && (drag.from < i ? "drop-after" : "drop-before"), drag?.from === i && "dragging")}
                draggable={!running}
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = "move";
                  e.dataTransfer.setData("text/plain", r.sha);
                  setDrag({ from: i, over: i });
                }}
                onDragOver={(e) => {
                  if (!drag) return;
                  e.preventDefault();
                  if (drag.over !== i) setDrag({ ...drag, over: i });
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  if (drag) move(drag.from, i);
                  setDrag(null);
                }}
                onDragEnd={() => setDrag(null)}
              >
                <div className="rb-line">
                  <button
                    type="button"
                    className="rb-grip"
                    data-drag-handle
                    aria-label={t("{n}번째 커밋 옮기기 (Alt+↑/↓)", { n: i + 1 })}
                    data-tip={t("끌거나 Alt+↑/↓로 순서 바꾸기")}
                    onKeyDown={(e) => {
                      if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
                      e.preventDefault();
                      const to = i + (e.key === "ArrowUp" ? -1 : 1);
                      move(i, to);
                      requestAnimationFrame(() => listRef.current?.querySelectorAll<HTMLElement>(".rb-grip")[to]?.focus());
                    }}
                  >
                    <GripVertical size={14} />
                  </button>
                  <Select label={t("동작")} className="rb-act" value={r.action} options={actions} onChange={(a) => update(i, { action: a })} disabled={running} />
                  <span className="rb-sha mono">{r.short}</span>
                  <span className={cx("rb-sum", r.action === "drop" && "struck")}>{r.summary}</span>
                  <span className="rb-meta">
                    {r.author} · {relTime(r.time)}
                  </span>
                </div>
                {(r.action === "reword" || r.action === "squash") && (
                  <textarea
                    className={cx("input ta rb-msg", r.action === "reword" && !r.message.trim() && "bad")}
                    value={r.message}
                    placeholder={r.action === "squash" ? t("합친 커밋의 메시지 (비워 두면 두 메시지를 이어 붙입니다)") : t("새 커밋 메시지")}
                    aria-label={r.action === "squash" ? t("합친 커밋의 메시지") : t("새 커밋 메시지")}
                    onChange={(e) => update(i, { message: e.target.value })}
                    rows={2}
                    disabled={running}
                  />
                )}
                {meld && i > 0 && <span className="rb-note">{t("바로 위 커밋에 합쳐집니다")}</span>}
              </div>
            );
          })}
        </div>
      )}
      {issues.length > 0 && rows && rows.length > 0 && (
        <p className="field-hint bad rb-issue">{issues.join(" ")}</p>
      )}
      {runError && (
        <div className="alert error slim" role="alert">
          <CircleAlert size={15} />
          <div>
            <b>{planMoved ? t("그사이 브랜치가 바뀌었습니다.") : t("커밋 정리를 시작하지 못했습니다.")}</b>
            <span className="dim">{planMoved ? t("목록을 다시 불러와서 다시 고르세요.") : t("아래 내용을 확인하세요.")}</span>
            <Details text={runError.message} />
            {planMoved && (
              <Button className="xs" onClick={() => setNonce((n) => n + 1)}>
                <RotateCw size={12} />
                {t("다시 불러오기")}
              </Button>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}
