// The Merge confirmation with its options: plain, --no-ff, --ff-only or --squash.
import { useState } from "react";
import { readJson, writeJson } from "../core/storage";
import { t } from "../i18n";
import type { MergeMode } from "../protocol";
import { Button, Modal } from "../ui/primitives";
import { Options } from "./Options";

/** The last choice, per computer. */
const MODE_KEY = "ratatosk.mergeMode";
const MODES: MergeMode[] = ["default", "noFf", "ffOnly", "squash"];

export function MergeDialog({
  source,
  into,
  checkout,
  supported,
  onMerge,
  onClose,
}: {
  source: string;
  into: string;
  /** `into` is not checked out yet. */
  checkout?: boolean;
  /** The server honors `mode`; without that only the plain merge is offered. */
  supported: boolean;
  onMerge: (mode: MergeMode) => void;
  onClose: () => void;
}) {
  const [picked, setPicked] = useState<MergeMode>(() => {
    const saved = readJson<MergeMode>(MODE_KEY, "default");
    return MODES.includes(saved) ? saved : "default";
  });
  const mode = supported ? picked : "default";
  const label: Record<MergeMode, [string, string]> = {
    default: [t("기본"), t("Fast-forward할 수 있으면 하고, 아니면 Merge 커밋을 만듭니다.")],
    noFf: [t("항상 Merge 커밋"), t("Fast-forward할 수 있어도 Merge 커밋을 남깁니다.")],
    ffOnly: [t("Fast-forward만"), t("Merge 커밋이 필요하면 아무것도 하지 않습니다.")],
    squash: [t("Squash (커밋 하나로 합치기)"), t("바뀐 내용만 스테이징합니다. 커밋은 직접 합니다.")],
  };
  const go = () => {
    if (supported) writeJson(MODE_KEY, mode);
    onMerge(mode);
    onClose();
  };
  return (
    <Modal
      title="Merge"
      onClose={onClose}
      width={440}
      footer={
        <>
          <Button onClick={onClose}>{t("취소")}</Button>
          <Button variant="primary" data-autofocus onClick={go}>
            Merge
          </Button>
        </>
      }
    >
      <div className="dialog-text">{checkout ? t("{b:으로} 전환하고 {a:을} Merge합니다.", { a: source, b: into }) : t("{name:을} {cur}에 Merge합니다.", { name: source, cur: into })}</div>
      <Options
        label={t("Merge 방식")}
        value={mode}
        onChange={setPicked}
        options={MODES.map((m) => ({ value: m, label: label[m][0], hint: label[m][1], disabled: !supported && m !== "default" }))}
      />
      {!supported && <p className="field-hint">{t("서버 프로그램을 업데이트하면 다른 방식을 고를 수 있습니다.")}</p>}
    </Modal>
  );
}
