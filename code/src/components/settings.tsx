/** Building blocks for the Settings page: titled groups of label/control rows. */
import { useId, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/** A titled card of rows. Rows are separated by hairlines. */
export function SettingsGroup({
  title,
  description,
  actions,
  children,
  className,
}: {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("space-y-2", className)}>
      {title || actions ? (
        <div className="flex flex-wrap items-end justify-between gap-2 px-1">
          <div className="min-w-0">
            {title ? <h3 className="toki-section-title">{title}</h3> : null}
            {description ? <p className="mt-1 text-xs text-text-muted">{description}</p> : null}
          </div>
          {actions ? <div className="flex items-center gap-2">{actions}</div> : null}
        </div>
      ) : null}
      <div className="divide-y divide-border rounded-lg border border-border bg-surface">{children}</div>
    </section>
  );
}

/** One setting: label + hint on the left, its control on the right (stacks when narrow). */
export function SettingsRow({
  label,
  hint,
  htmlFor,
  hintId,
  children,
  stacked,
}: {
  label: ReactNode;
  hint?: ReactNode;
  htmlFor?: string;
  hintId?: string;
  children?: ReactNode;
  /** Put the control under the label (wide inputs, option grids). */
  stacked?: boolean;
}) {
  const autoHintId = useId();
  const resolvedHintId = hint ? (hintId ?? autoHintId) : undefined;
  return (
    <div
      className={cn(
        "px-4 py-3.5",
        stacked ? "space-y-3" : "flex flex-wrap items-center justify-between gap-x-6 gap-y-2",
      )}
    >
      <div className="min-w-0 flex-1">
        {htmlFor ? (
          <label htmlFor={htmlFor} className="block text-sm font-medium text-text">
            {label}
          </label>
        ) : (
          <span className="block text-sm font-medium text-text">{label}</span>
        )}
        {hint ? (
          <span id={resolvedHintId} className="mt-0.5 block text-xs text-text-muted">
            {hint}
          </span>
        ) : null}
      </div>
      {children ? <div className={cn(!stacked && "shrink-0")}>{children}</div> : null}
    </div>
  );
}

/** Accessible on/off switch. */
export function Switch({
  checked,
  onChange,
  label,
  id,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label: string;
  id?: string;
}) {
  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={cn(
        "toki-hit toki-hit-lg relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors duration-150",
        checked ? "bg-accent" : "bg-surface-active ring-1 ring-inset ring-border-control",
      )}
    >
      <span
        className={cn(
          "inline-block size-3.5 rounded-full transition-transform duration-150",
          checked ? "translate-x-[18px] bg-accent-fg" : "translate-x-[3px] bg-text-secondary",
        )}
        aria-hidden
      />
    </button>
  );
}
