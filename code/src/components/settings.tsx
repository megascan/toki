/** Building blocks for the Settings page: titled groups of label/control rows. */
import { createContext, useContext, useId, type ReactNode } from "react";
import { cn } from "@/lib/utils";

type SettingsFieldContextValue = {
  labelId: string;
  hintId?: string;
};

const SettingsFieldContext = createContext<SettingsFieldContextValue | null>(null);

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
  children,
  stacked,
}: {
  label: ReactNode;
  hint?: ReactNode;
  htmlFor?: string;
  children?: ReactNode;
  /** Put the control under the label (wide inputs, option grids). */
  stacked?: boolean;
}) {
  const baseId = useId();
  const labelId = `${baseId}-label`;
  const hintId = hint ? `${baseId}-hint` : undefined;
  const Label = htmlFor ? "label" : "div";
  return (
    <SettingsFieldContext.Provider value={{ labelId, hintId }}>
      <div
        className={cn(
          "px-4 py-3.5",
          stacked ? "space-y-3" : "flex flex-wrap items-center justify-between gap-x-6 gap-y-2",
        )}
      >
        <Label htmlFor={htmlFor} className="block min-w-0 flex-1">
          <span id={labelId} className="block text-sm font-medium text-text">
            {label}
          </span>
          {hint ? (
            <span id={hintId} className="mt-0.5 block text-xs text-text-muted">
              {hint}
            </span>
          ) : null}
        </Label>
        {children ? <div className={cn(!stacked && "shrink-0")}>{children}</div> : null}
      </div>
    </SettingsFieldContext.Provider>
  );
}

/** Accessible on/off switch. */
export function Switch({
  checked,
  onChange,
  label,
  id,
  labelledBy,
  describedBy,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  /** Fallback accessible name when rendered without a visible label or SettingsRow. */
  label?: string;
  id?: string;
  labelledBy?: string;
  describedBy?: string;
}) {
  const field = useContext(SettingsFieldContext);
  const ariaLabelledBy = labelledBy ?? field?.labelId;
  const ariaDescribedBy = describedBy ?? field?.hintId;
  const ariaLabel = ariaLabelledBy ? undefined : label;

  return (
    <button
      id={id}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby={ariaLabelledBy}
      aria-describedby={ariaDescribedBy}
      aria-label={ariaLabel}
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
