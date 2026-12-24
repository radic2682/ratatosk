// A short list of choices with one line of explanation each (dialogs): a filled row marks the pick.
import { cx } from "../ui/util";

export interface Option<T extends string> {
  value: T;
  label: string;
  hint: string;
  disabled?: boolean;
}

export function Options<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: Option<T>[]; onChange: (v: T) => void }) {
  const enabled = options.filter((o) => !o.disabled);
  const step = (by: number, el: HTMLElement) => {
    const next = enabled[(enabled.findIndex((o) => o.value === value) + by + enabled.length) % enabled.length];
    if (!next) return;
    onChange(next.value);
    el.parentElement?.querySelector<HTMLElement>(`[data-value="${next.value}"]`)?.focus();
  };
  return (
    <div className="opts" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          data-value={o.value}
          aria-checked={o.value === value}
          tabIndex={o.value === value ? 0 : -1}
          disabled={o.disabled}
          className={cx("opt", o.value === value && "on")}
          onClick={() => onChange(o.value)}
          onKeyDown={(e) => {
            const by = e.key === "ArrowDown" || e.key === "ArrowRight" ? 1 : e.key === "ArrowUp" || e.key === "ArrowLeft" ? -1 : 0;
            if (!by) return;
            e.preventDefault();
            step(by, e.currentTarget);
          }}
        >
          <span className="opt-dot" aria-hidden="true" />
          <span className="opt-t">
            <b>{o.label}</b>
            <span>{o.hint}</span>
          </span>
        </button>
      ))}
    </div>
  );
}
