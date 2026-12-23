import { useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ChevronRight, LoaderCircle, X } from "lucide-react";
import { t } from "../i18n";
import { cx } from "./util";
import { maskUrlsInText } from "../core/text";

const modalStack: number[] = [];
let modalSeq = 0;

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & { tip?: string; kbd?: string; active?: boolean };

/** Square 28px icon-only button; `tip` doubles as its accessible name. */
export function IconButton({ tip, kbd, active, className, children, ...rest }: BtnProps & { tip: string }) {
  return (
    <button type="button" className={cx("ib", active && "on", className)} aria-label={tip} data-tip={tip} data-tip-kbd={kbd} {...rest}>
      {children}
    </button>
  );
}

export function Button({
  variant = "default",
  tip,
  kbd,
  className,
  children,
  ...rest
}: BtnProps & { variant?: "default" | "primary" | "danger" | "ghost" }) {
  return (
    <button type="button" className={cx("btn", variant !== "default" && variant, className)} data-tip={tip} data-tip-kbd={kbd} {...rest}>
      {children}
    </button>
  );
}

export function Spinner({ size = 14 }: { size?: number }) {
  return <LoaderCircle size={size} className="spin" aria-hidden="true" />;
}

export function Checkbox({ checked, onChange, label, disabled, tip }: { checked: boolean; onChange: (v: boolean) => void; label: ReactNode; disabled?: boolean; tip?: string }) {
  return (
    <label className={cx("chk", disabled && "disabled")} data-tip={tip}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span className="box" aria-hidden="true">
        {checked && <Check size={11} strokeWidth={3} />}
      </span>
      {label}
    </label>
  );
}

/** On/off switch for settings rows; `label` is its accessible name (the row shows the text). */
export function Switch({ checked, onChange, label, disabled, id }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean; id?: string }) {
  return (
    <button type="button" role="switch" id={id} aria-checked={checked} aria-label={label} className={cx("switch", checked && "on")} disabled={disabled} onClick={() => onChange(!checked)}>
      <span className="switch-knob" aria-hidden="true" />
    </button>
  );
}

export function Modal({
  title,
  onClose,
  children,
  footer,
  width = 420,
  icon,
  persistent,
}: {
  title: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  width?: number;
  icon?: ReactNode;
  /** A click on the scrim does not close it (Esc and the X button still do). */
  persistent?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const me = ++modalSeq;
    modalStack.push(me);
    const prev = document.activeElement as HTMLElement | null;
    const el = ref.current;
    const first = el?.querySelector<HTMLElement>("[data-autofocus]") ?? el?.querySelector<HTMLElement>("input,textarea,.dialog-foot button.primary,.dialog-foot button.danger");
    (first ?? el)?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || modalStack[modalStack.length - 1] !== me) return;
      if (e.key === "Escape") {
        // A menu opened from inside the dialog (our Select) closes first.
        if (document.querySelector(".ctx-menu")) return;
        e.stopPropagation();
        e.preventDefault();
        closeRef.current();
      } else if (e.key === "Tab" && el) {
        const items = [...el.querySelectorAll<HTMLElement>("button:not(:disabled),input:not(:disabled),textarea:not(:disabled),summary,[tabindex='0']")];
        if (!items.length) return;
        const i = items.indexOf(document.activeElement as HTMLElement);
        if (e.shiftKey && i <= 0) {
          e.preventDefault();
          items[items.length - 1].focus();
        } else if (!e.shiftKey && i === items.length - 1) {
          e.preventDefault();
          items[0].focus();
        }
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      modalStack.splice(modalStack.indexOf(me), 1);
      if (prev?.isConnected) prev.focus();
    };
  }, []);

  return createPortal(
    <div className="scrim" onMouseDown={(e) => !persistent && e.target === e.currentTarget && onClose()}>
      <div className="dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} ref={ref} tabIndex={-1} style={{ width }}>
        <div className="dialog-head">
          {icon}
          <h2 id={titleId}>{title}</h2>
          <IconButton tip={t("닫기")} kbd="Esc" onClick={onClose} className="dialog-x">
            <X size={16} />
          </IconButton>
        </div>
        <div className="dialog-body">{children}</div>
        {footer && <div className="dialog-foot">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  danger,
  onConfirm,
  onClose,
}: {
  title: string;
  message: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Modal
      title={title}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose} data-autofocus={danger ? true : undefined}>
            {t("취소")}
          </Button>
          <Button
            variant={danger ? "danger" : "primary"}
            data-autofocus={danger ? undefined : true}
            onClick={() => {
              onConfirm();
              onClose();
            }}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <div className="dialog-text">{message}</div>
    </Modal>
  );
}

/** Raw output (git stderr, ssh errors) folded under "자세히". */
export function Details({ text, open: initial = false }: { text: string; open?: boolean }) {
  const [open, setOpen] = useState(initial);
  if (!text.trim()) return null;
  // git output can name a remote URL with a token in it.
  return (
    <div className="details">
      <button type="button" className="details-t" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        {t("자세히")}
      </button>
      {open && <pre className="err-pre selectable">{maskUrlsInText(text)}</pre>}
    </div>
  );
}

export interface ErrorAction {
  label: string;
  danger?: boolean;
  /** The way forward to suggest: the main button, focused, in place of 닫기. */
  primary?: boolean;
  /** A last resort: text only, at the dialog's far left. */
  quiet?: boolean;
  run: () => void;
}

export function ErrorDialog({
  title,
  hint,
  detail,
  actions,
  onClose,
}: {
  title: string;
  hint: string;
  detail: string;
  /** Extra buttons that offer a way forward (e.g. Pull, 강제 Push). */
  actions?: ErrorAction[];
  onClose: () => void;
}) {
  const main = actions?.find((a) => a.primary);
  const button = (a: ErrorAction) => (
    <Button
      key={a.label}
      variant={a.primary ? "primary" : a.quiet ? "ghost" : a.danger ? "danger" : undefined}
      className={a.quiet ? cx("quiet", a.danger && "danger-text") : undefined}
      data-autofocus={a.primary ? true : undefined}
      onClick={() => {
        onClose();
        a.run();
      }}
    >
      {a.label}
    </Button>
  );
  return (
    <Modal
      title={title}
      onClose={onClose}
      width={520}
      footer={
        <>
          {actions?.filter((a) => a.quiet).map(button)}
          {actions?.filter((a) => !a.quiet && a !== main).map(button)}
          <Button variant={main ? "default" : "primary"} data-autofocus={main ? undefined : true} onClick={onClose}>
            {actions?.length ? t("닫기") : t("확인")}
          </Button>
          {main && button(main)}
        </>
      }
    >
      <p className="err-sentence">{maskUrlsInText(hint)}</p>
      <Details text={detail} />
    </Modal>
  );
}

/** Closes on outside click / Escape. */
export function useDismiss(open: boolean, ref: React.RefObject<HTMLElement | null>, close: () => void) {
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.isComposing) close();
    };
    window.addEventListener("mousedown", down);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("mousedown", down);
      window.removeEventListener("keydown", key);
    };
  }, [open, ref, close]);
}
