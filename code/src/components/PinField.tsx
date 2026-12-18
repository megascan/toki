import { useEffect, useRef, type Ref } from "react";
import { PIN_LENGTH } from "@/lib/profiles";
import { cn } from "@/lib/utils";

/**
 * Masked PIN entry: digits only, one box per digit over a single real input
 * (so paste, backspace and screen readers behave). Calls onComplete once full.
 */
export function PinField({
  value,
  onChange,
  onComplete,
  label,
  autoFocus = false,
  invalid = false,
  disabled = false,
  inputRef,
}: {
  value: string;
  onChange: (v: string) => void;
  onComplete?: (v: string) => void;
  label: string;
  autoFocus?: boolean;
  invalid?: boolean;
  disabled?: boolean;
  inputRef?: Ref<HTMLInputElement>;
}) {
  const localRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (autoFocus && !disabled) localRef.current?.focus();
  }, [autoFocus, disabled]);

  function setRefs(el: HTMLInputElement | null) {
    localRef.current = el;
    if (typeof inputRef === "function") inputRef(el);
    else if (inputRef && "current" in inputRef) inputRef.current = el;
  }

  return (
    <label className="group relative block w-fit cursor-text">
      <span className="sr-only">{label}</span>
      <input
        ref={setRefs}
        type="password"
        inputMode="numeric"
        autoComplete="off"
        maxLength={PIN_LENGTH}
        value={value}
        disabled={disabled}
        aria-invalid={invalid || undefined}
        onChange={(e) => {
          const next = e.target.value.replace(/\D/g, "").slice(0, PIN_LENGTH);
          onChange(next);
          if (next.length === PIN_LENGTH) onComplete?.(next);
        }}
        className="peer absolute inset-0 opacity-0"
      />
      <span
        className="flex gap-2.5 rounded-md peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-accent"
        aria-hidden
      >
        {Array.from({ length: PIN_LENGTH }, (_, i) => (
          <span
            key={i}
            className={cn(
              "flex size-12 items-center justify-center rounded-md border bg-surface text-xl transition-colors",
              invalid
                ? "border-error"
                : i === value.length
                  ? "border-border-control group-focus-within:border-accent group-focus-within:ring-2 group-focus-within:ring-accent/40"
                  : "border-border-control",
              disabled && "opacity-50",
            )}
          >
            {i < value.length ? "•" : ""}
          </span>
        ))}
      </span>
    </label>
  );
}
