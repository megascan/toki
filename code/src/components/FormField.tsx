/**
 * Accessible form primitives built on React 19 `useId()`:
 * - `FormField`: native `<label htmlFor>` + optional hint + optional `FormError`,
 *   wiring `id`, `aria-describedby`, and `aria-invalid` onto the child control.
 * - `FieldGroup`: semantic `<fieldset>` + `<legend>` for multi-control groups,
 *   with an optional hint linked via `aria-describedby`.
 * - `FormError`: `<p role="alert">` with an `id` for `aria-describedby` linking.
 */
import { useId, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/** Join non-empty IDs into a space-separated `aria-describedby` value. */
export function joinIds(...ids: (string | false | null | undefined)[]): string | undefined {
  const value = ids.filter((id): id is string => Boolean(id)).join(" ");
  return value || undefined;
}

export interface FormFieldControlProps {
  id: string;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean;
}

export function FormError({
  id,
  children,
  className,
}: {
  id?: string;
  children?: ReactNode;
  className?: string;
}) {
  if (!children) return null;
  return (
    <p id={id} role="alert" className={cn("text-xs text-error", className)}>
      {children}
    </p>
  );
}

export function FormField({
  label,
  hint,
  error,
  id,
  describedBy,
  className,
  headerClassName,
  labelClassName,
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  id?: string;
  describedBy?: string;
  className?: string;
  headerClassName?: string;
  labelClassName?: string;
  children: (props: FormFieldControlProps) => ReactNode;
}) {
  const generatedId = useId();
  const inputId = id ?? generatedId;
  const hintId = hint ? `${inputId}-hint` : undefined;
  const errorId = error ? `${inputId}-error` : undefined;
  const ariaDescribedBy = joinIds(hintId, errorId, describedBy);

  return (
    <div className={cn("space-y-2", className)}>
      <div className={cn("flex flex-wrap items-baseline gap-x-2", headerClassName)}>
        <label htmlFor={inputId} className={cn("toki-label", labelClassName)}>
          {label}
        </label>
        {hint ? (
          <span id={hintId} className="text-[11px] text-text-muted">
            {hint}
          </span>
        ) : null}
      </div>
      {children({
        id: inputId,
        "aria-describedby": ariaDescribedBy,
        "aria-invalid": error ? true : undefined,
      })}
      <FormError id={errorId}>{error}</FormError>
    </div>
  );
}

export function FieldGroup({
  label,
  hint,
  className,
  labelClassName,
  contentClassName,
  children,
}: {
  label: ReactNode;
  hint?: ReactNode;
  className?: string;
  labelClassName?: string;
  contentClassName?: string;
  children: ReactNode | ((props: { hintId?: string }) => ReactNode);
}) {
  const generatedHintId = useId();
  const hintId = hint ? generatedHintId : undefined;
  const content = typeof children === "function" ? children({ hintId }) : children;

  return (
    <fieldset aria-describedby={hintId} className={cn("min-w-0 border-0 p-0", className)}>
      {hint ? (
        <>
          <legend className={cn("toki-label float-left mr-2 p-0 leading-4", labelClassName)}>{label}</legend>
          <span id={hintId} className="block text-[11px] leading-4 text-text-muted">
            {hint}
          </span>
          <div className={cn("clear-both pt-2", contentClassName)}>{content}</div>
        </>
      ) : (
        <>
          <legend className={cn("toki-label mb-2 p-0", labelClassName)}>{label}</legend>
          {content}
        </>
      )}
    </fieldset>
  );
}
