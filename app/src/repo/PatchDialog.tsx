// "패치 적용": a picked file or pasted text, applied as commits (git am) or as file changes only.
import { useState } from "react";
import { FileText, FolderOpen, X } from "lucide-react";
import { base64ToBytes, isMailPatch, patchSummary, textToPatch } from "../core/patch";
import { t } from "../i18n";
import { MAX_PATCH, type PatchMode } from "../protocol";
import { Button, Details, IconButton, Modal, Spinner } from "../ui/primitives";
import { Options } from "./Options";
import { patchFiles, type OpenedPatch } from "./patchFiles";

export interface PatchFailure {
  text: string;
  detail: string;
}

export function PatchDialog({
  initialText = "",
  apply,
  onClose,
}: {
  initialText?: string;
  /** Resolves null when the dialog is done with (applied, or stopped on conflicts). */
  apply: (data: string, mode: PatchMode) => Promise<PatchFailure | null>;
  onClose: () => void;
}) {
  const [text, setText] = useState(initialText);
  const [file, setFile] = useState<OpenedPatch | null>(null);
  const [mode, setMode] = useState<PatchMode>("am");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<PatchFailure | null>(null);

  const shown = file ? new TextDecoder().decode(base64ToBytes(file.data)) : text;
  const empty = !shown.trim();
  const mail = isMailPatch(shown);
  const picked: PatchMode = !empty && !mail ? "apply" : mode;
  const sum = empty ? null : patchSummary(shown);
  const tooBig = () => ({ text: t("패치가 20MB보다 큽니다."), detail: "" });

  const choose = async () => {
    try {
      const f = await patchFiles.open();
      if (!f) return;
      setError(f.tooLarge ? tooBig() : null);
      setFile(f.tooLarge ? null : f);
    } catch (e) {
      setError({ text: String(e), detail: "" });
    }
  };
  const submit = async () => {
    if (empty || busy) return;
    const data = file ? file.data : textToPatch(text);
    if (data.length > (MAX_PATCH / 3) * 4 + 4) return setError(tooBig());
    setBusy(true);
    setError(null);
    const failed = await apply(data, picked);
    setBusy(false);
    if (failed) setError(failed);
    else onClose();
  };

  return (
    <Modal
      title={t("패치 적용")}
      onClose={onClose}
      width={520}
      persistent
      footer={
        <>
          <span className="patch-sum">{sum && (sum.commits ? t("커밋 {c}개, 파일 {f}개", { c: sum.commits, f: sum.files }) : t("파일 {n}개", { n: sum.files }))}</span>
          <Button onClick={onClose}>{t("취소")}</Button>
          <Button variant="primary" disabled={empty || busy} onClick={submit}>
            {busy && <Spinner />}
            {t("적용")}
          </Button>
        </>
      }
    >
      <div className="patch-pick">
        <Button onClick={choose} disabled={busy}>
          <FolderOpen size={14} />
          {t("파일 고르기")}
        </Button>
        {file ? (
          <span className="patch-file">
            <FileText size={13} />
            <span className="patch-file-n">{file.name}</span>
            <IconButton tip={t("파일 빼기")} onClick={() => setFile(null)}>
              <X size={13} />
            </IconButton>
          </span>
        ) : (
          <span className="dim">{t("또는 아래에 붙여 넣으세요")}</span>
        )}
      </div>
      <textarea
        className="input ta patch-ta mono"
        aria-label={t("패치 내용")}
        value={file ? shown.slice(0, 20000) : text}
        readOnly={!!file}
        spellCheck={false}
        wrap="off"
        placeholder={"From 3f2a1b9…\nSubject: [PATCH] …"}
        data-autofocus
        onChange={(e) => {
          setText(e.target.value);
          setError(null);
        }}
      />
      <Options
        label={t("적용 방식")}
        value={picked}
        onChange={setMode}
        options={[
          {
            value: "am",
            label: t("커밋으로 적용 (git am)"),
            hint: !empty && !mail ? t("커밋 정보가 없는 diff라 쓸 수 없습니다.") : t("작성자와 메시지를 살려 커밋을 만듭니다."),
            disabled: !empty && !mail,
          },
          { value: "apply", label: t("파일만 바꾸기 (git apply)"), hint: t("작업 폴더만 바꿉니다. 커밋은 직접 합니다.") },
        ]}
      />
      {error && (
        <div className="patch-err" role="alert">
          <p className="field-hint bad">{error.text}</p>
          <Details text={error.detail} />
        </div>
      )}
    </Modal>
  );
}
