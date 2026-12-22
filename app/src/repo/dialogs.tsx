// Small form dialogs for branch, tag, remote, stash and force-push flows.
import { useState, type ReactNode } from "react";
import { TriangleAlert } from "lucide-react";
import { t } from "../i18n";
import type { FileChange } from "../protocol";
import { Button, Checkbox, Modal, Spinner } from "../ui/primitives";
import { cx } from "../ui/util";

export interface Field {
  key: string;
  label: string;
  placeholder?: string;
  initial?: string;
  mono?: boolean;
  /** Returns an error message, or null when fine. Empty values are always invalid. */
  validate?: (v: string) => string | null;
  multiline?: boolean;
  optional?: boolean;
}

const refName = (v: string) => (!/^[\w./-]+$/.test(v) || v.endsWith("/") || v.endsWith(".") || v.includes("..") || v.startsWith("-") ? t("쓸 수 없는 이름입니다. 영문, 숫자와 - _ . / 만 됩니다.") : null);
export const validators = { refName };

/** One or more text fields plus optional checkboxes; `onSubmit` returns true to close. */
export function FormDialog({
  title,
  fields,
  checks = [],
  confirmLabel,
  danger,
  note,
  onSubmit,
  onClose,
}: {
  title: string;
  fields: Field[];
  checks?: { key: string; label: string; initial?: boolean; hint?: string }[];
  confirmLabel: string;
  danger?: boolean;
  note?: ReactNode;
  onSubmit: (values: Record<string, string>, flags: Record<string, boolean>) => Promise<boolean>;
  onClose: () => void;
}) {
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(fields.map((f) => [f.key, f.initial ?? ""])));
  const [flags, setFlags] = useState<Record<string, boolean>>(() => Object.fromEntries(checks.map((c) => [c.key, !!c.initial])));
  const [busy, setBusy] = useState(false);
  const errors = Object.fromEntries(fields.map((f) => [f.key, values[f.key] && f.validate ? f.validate(values[f.key]) : null]));
  const missing = fields.some((f) => !f.optional && !values[f.key].trim());
  const invalid = Object.values(errors).some(Boolean);
  const submit = async () => {
    if (missing || invalid || busy) return;
    setBusy(true);
    const ok = await onSubmit(
      Object.fromEntries(Object.entries(values).map(([k, v]) => [k, v.trim()])),
      flags,
    );
    setBusy(false);
    if (ok) onClose();
  };
  return (
    <Modal
      title={title}
      onClose={onClose}
      width={460}
      footer={
        <>
          <Button onClick={onClose}>{t("취소")}</Button>
          <Button variant={danger ? "danger" : "primary"} disabled={missing || invalid || busy} onClick={submit}>
            {busy && <Spinner />}
            {confirmLabel}
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        {note && <div className="dialog-text form-note">{note}</div>}
        {fields.map((f, i) => (
          <div key={f.key} className="form-field">
            <label className="field-label" htmlFor={`fd-${f.key}`}>
              {f.label}
            </label>
            {f.multiline ? (
              <textarea
                id={`fd-${f.key}`}
                className="input ta form-ta"
                value={values[f.key]}
                placeholder={f.placeholder}
                onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
              />
            ) : (
              <input
                id={`fd-${f.key}`}
                className={cx("input", f.mono && "mono", errors[f.key] && "bad")}
                value={values[f.key]}
                placeholder={f.placeholder}
                spellCheck={false}
                data-autofocus={i === 0 ? true : undefined}
                onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
              />
            )}
            {errors[f.key] && <p className="field-hint bad">{errors[f.key]}</p>}
          </div>
        ))}
        {checks.map((c) => (
          <div key={c.key} className="form-check">
            <Checkbox checked={flags[c.key]} onChange={(v) => setFlags({ ...flags, [c.key]: v })} label={c.label} />
            {c.hint && <p className="field-hint">{c.hint}</p>}
          </div>
        ))}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

/** Stash with a message, optionally only some files. */
export function StashDialog({
  files,
  onSubmit,
  onClose,
}: {
  files: FileChange[];
  onSubmit: (message: string | null, paths: string[] | null, untracked: boolean) => Promise<boolean>;
  onClose: () => void;
}) {
  const [message, setMessage] = useState("");
  const [picked, setPicked] = useState<Set<string>>(() => new Set(files.map((f) => f.path)));
  const [untracked, setUntracked] = useState(true);
  const [busy, setBusy] = useState(false);
  const all = picked.size === files.length;
  const submit = async () => {
    if (!picked.size || busy) return;
    setBusy(true);
    const ok = await onSubmit(message.trim() || null, all ? null : [...picked], untracked);
    setBusy(false);
    if (ok) onClose();
  };
  return (
    <Modal
      title={t("Stash")}
      onClose={onClose}
      width={480}
      footer={
        <>
          <Button onClick={onClose}>{t("취소")}</Button>
          <Button variant="primary" disabled={!picked.size || busy} onClick={submit}>
            {busy && <Spinner />}
            {all ? t("모두 Stash") : t("파일 {n}개 Stash", { n: picked.size })}
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label className="field-label" htmlFor="stash-msg">
          {t("메시지 (선택)")}
        </label>
        <input id="stash-msg" className="input" value={message} onChange={(e) => setMessage(e.target.value)} data-autofocus placeholder={t("무엇을 치워 두는지")} />
        <div className="stash-files">
          <div className="stash-files-h">
            <Checkbox checked={all} onChange={(v) => setPicked(v ? new Set(files.map((f) => f.path)) : new Set())} label={t("파일 {n}개", { n: files.length })} />
          </div>
          {files.map((f) => (
            <Checkbox
              key={f.path}
              checked={picked.has(f.path)}
              onChange={(v) =>
                setPicked((s) => {
                  const n = new Set(s);
                  if (v) n.add(f.path);
                  else n.delete(f.path);
                  return n;
                })
              }
              label={<span className="mono stash-path">{f.path}</span>}
            />
          ))}
        </div>
        <Checkbox checked={untracked} onChange={setUntracked} label={t("새 파일도 포함")} />
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

/** After a non-fast-forward rejection: explain --force-with-lease before doing it. */
export function ForcePushDialog({ branch, onConfirm, onClose }: { branch: string; onConfirm: () => void; onClose: () => void }) {
  return (
    <Modal
      title={t("강제 Push")}
      icon={<TriangleAlert size={18} className="warn-ic" />}
      onClose={onClose}
      width={480}
      footer={
        <>
          <Button onClick={onClose} data-autofocus>
            {t("취소")}
          </Button>
          <Button
            variant="danger"
            onClick={() => {
              onConfirm();
              onClose();
            }}
          >
            {t("강제 Push")}
          </Button>
        </>
      }
    >
      <p className="dialog-text">{t("원격의 {branch:을} 내 브랜치로 덮어씁니다. 원격에만 있는 커밋은 다른 사람이 올린 것이라도 사라집니다.", { branch })}</p>
      <p className="dialog-note">{t("--force-with-lease로 보내므로, 마지막으로 받아 온 뒤 누가 새로 Push했다면 거절됩니다.")}</p>
    </Modal>
  );
}
