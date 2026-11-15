// "PR 만들기": target remote (when several forge remotes), base branch, title (prefilled from
// the branch's last commit), description and draft. The branch must already be pushed.
import { useState } from "react";
import { GitPullRequestCreate } from "lucide-react";
import { t } from "../i18n";
import { Button, Checkbox, Details, Modal, Spinner } from "../ui/primitives";
import { Select } from "../ui/Select";
import { toForgeError, type ForgeError, type ForgeKind } from "./api";
import { errorLine, prWord } from "./util";

export interface PrTarget {
  /** Remote name (shown) and URL (sent). */
  name: string;
  url: string;
  repo: string;
  /** Branches on that remote, without the remote prefix. */
  branches: string[];
}

export function CreatePrDialog({
  kind,
  headRemote,
  targets,
  initialTarget,
  initialBase,
  initialTitle,
  initialBody,
  onSubmit,
  onClose,
}: {
  kind: ForgeKind | null;
  /** `remote/branch` the PR is made from, for the note. */
  headRemote: string;
  targets: PrTarget[];
  initialTarget: string;
  initialBase: string | null;
  initialTitle: string;
  initialBody: string;
  onSubmit: (v: { target: PrTarget; base: string; title: string; body: string; draft: boolean }) => Promise<void>;
  onClose: () => void;
}) {
  const word = prWord(kind);
  const [targetName, setTargetName] = useState(initialTarget);
  const target = targets.find((x) => x.name === targetName) ?? targets[0];
  const [base, setBase] = useState<string>(initialBase ?? target?.branches[0] ?? "");
  const [title, setTitle] = useState(initialTitle);
  const [body, setBody] = useState(initialBody);
  const [draft, setDraft] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ForgeError | null>(null);
  const sameBranch = !!target && `${target.name}/${base}` === headRemote;
  const ready = !!target && !!base && !!title.trim() && !busy && !sameBranch;

  const submit = async () => {
    if (!ready || !target) return;
    setBusy(true);
    setError(null);
    try {
      await onSubmit({ target, base, title: title.trim(), body, draft });
      onClose();
    } catch (e) {
      setError(toForgeError(e));
      setBusy(false);
    }
  };

  return (
    <Modal
      title={t("{pr} 만들기", { pr: word })}
      icon={<GitPullRequestCreate size={16} />}
      onClose={onClose}
      width={520}
      footer={
        <>
          <Button onClick={onClose}>{t("취소")}</Button>
          <Button variant="primary" disabled={!ready} onClick={() => void submit()}>
            {busy && <Spinner />}
            {t("만들기")}
          </Button>
        </>
      }
    >
      <form
        className="pr-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <p className="dialog-text form-note">{t("{head:을} 대상 브랜치에 Merge해 달라고 요청합니다.", { head: headRemote })}</p>
        <div className="pr-form-row">
          {targets.length > 1 && (
            <div className="form-field">
              <span className="field-label">{t("저장소")}</span>
              <Select
                label={t("저장소")}
                value={target?.name ?? ""}
                options={targets.map((x) => ({ value: x.name, label: `${x.name} · ${x.repo}` }))}
                onChange={(v) => {
                  setTargetName(v);
                  const next = targets.find((x) => x.name === v);
                  if (next && !next.branches.includes(base)) setBase(next.branches[0] ?? "");
                }}
              />
            </div>
          )}
          <div className="form-field">
            <span className="field-label">{t("대상 브랜치")}</span>
            {target && target.branches.length > 0 ? (
              <Select label={t("대상 브랜치")} value={base} options={target.branches.map((b) => ({ value: b, label: b }))} onChange={setBase} />
            ) : (
              <input className="input mono" value={base} spellCheck={false} placeholder="main" onChange={(e) => setBase(e.target.value)} aria-label={t("대상 브랜치")} />
            )}
          </div>
        </div>
        {sameBranch && <p className="field-hint bad">{t("보낼 브랜치와 대상 브랜치가 같습니다.")}</p>}
        <div className="form-field">
          <label className="field-label" htmlFor="pr-title">
            {t("제목")}
          </label>
          <input id="pr-title" className="input" value={title} data-autofocus onChange={(e) => setTitle(e.target.value)} />
        </div>
        <div className="form-field">
          <label className="field-label" htmlFor="pr-body">
            {t("설명 (선택)")}
          </label>
          <textarea id="pr-body" className="input ta form-ta pr-body" value={body} placeholder={t("Markdown을 쓸 수 있습니다.")} onChange={(e) => setBody(e.target.value)} />
        </div>
        <div className="form-check">
          <Checkbox checked={draft} onChange={setDraft} label={t("초안으로 만들기")} />
        </div>
        {error && (
          <div className="pr-form-err" role="alert">
            <p className="field-hint bad">{errorLine(error)}</p>
            {error.detail && <Details text={error.detail} />}
          </div>
        )}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}
