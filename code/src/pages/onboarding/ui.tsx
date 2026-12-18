import { ArrowLeft } from "lucide-react";
import {
  type ButtonHTMLAttributes,
  type ReactNode,
  useEffect,
  useRef,
} from "react";
import { cn } from "@/lib/utils";

/**
 * One onboarding step. Remounted per step (keyed by the parent), so the
 * entrance animation replays and focus moves to the new heading for
 * keyboard / screen-reader users.
 */
export function StepFrame({
  eyebrow,
  title,
  lead,
  children,
  footer,
  focusHeading = true,
}: {
  eyebrow?: ReactNode;
  title: ReactNode;
  lead?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  /** Off when a step autofocuses its own input instead. */
  focusHeading?: boolean;
}) {
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  useEffect(() => {
    if (focusHeading) headingRef.current?.focus();
  }, [focusHeading]);

  return (
    <section
      className="toki-step-in space-y-6"
      aria-labelledby="onboarding-step-title"
    >
      <header className="space-y-2">
        {eyebrow ? <div className="toki-section-title">{eyebrow}</div> : null}
        <h1
          id="onboarding-step-title"
          ref={headingRef}
          tabIndex={-1}
          className="text-[26px] font-semibold leading-tight tracking-tight text-text outline-none"
        >
          {title}
        </h1>
        {lead ? (
          <p className="text-[15px] leading-relaxed text-text-secondary">
            {lead}
          </p>
        ) : null}
      </header>
      {children}
      {footer ? (
        <div className="flex flex-wrap items-center gap-3 pt-1">{footer}</div>
      ) : null}
    </section>
  );
}

/** Segmented bar + "Step n of m" + Back. Hidden on the welcome screen. */
export function StepProgress({
  current,
  total,
  onBack,
}: {
  current: number;
  total: number;
  onBack?: () => void;
}) {
  return (
    <div className="flex items-center gap-3">
      {onBack ? (
        <button
          type="button"
          onClick={onBack}
          className="-ml-2 flex size-8 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-surface-hover hover:text-text"
          aria-label="Back"
        >
          <ArrowLeft className="size-4" aria-hidden />
        </button>
      ) : null}
      <div
        className="flex flex-1 gap-1.5"
        role="progressbar"
        aria-valuemin={1}
        aria-valuemax={total}
        aria-valuenow={current}
        aria-label={`Step ${current} of ${total}`}
      >
        {Array.from(
          { length: total },
          (_, stepIdx) => `step-bar-${stepIdx}`,
        ).map((stepKey, i) => (
          <div
            key={stepKey}
            className={cn(
              "h-1 flex-1 rounded-full transition-colors duration-200",
              i < current ? "bg-accent" : "bg-surface-active",
            )}
          />
        ))}
      </div>
      <span className="shrink-0 text-xs tabular-nums text-text-muted">
        {current} / {total}
      </span>
    </div>
  );
}

export function PrimaryButton({
  children,
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      {...props}
      className={cn(
        "inline-flex h-10 items-center justify-center gap-2 rounded-md bg-accent px-5 text-sm font-semibold text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-50",
        className,
      )}
    >
      {children}
    </button>
  );
}

export function SecondaryButton({
  children,
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      {...props}
      className={cn(
        "inline-flex h-10 items-center justify-center gap-2 rounded-md border border-border bg-surface-hover px-4 text-sm font-medium text-text transition-colors hover:bg-surface-active disabled:opacity-50",
        className,
      )}
    >
      {children}
    </button>
  );
}

/** Low-emphasis text action ("Not now", "Cancel"). */
export function GhostButton({
  children,
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      {...props}
      className={cn(
        "inline-flex h-10 items-center rounded-md px-3 text-sm font-medium text-text-secondary transition-colors hover:bg-surface-hover hover:text-text disabled:opacity-50",
        className,
      )}
    >
      {children}
    </button>
  );
}

export function InlineError({ children }: { children: ReactNode }) {
  return (
    <p
      className="rounded-md border border-error/40 bg-error/10 px-3 py-2 text-sm text-error"
      role="alert"
    >
      {children}
    </p>
  );
}
