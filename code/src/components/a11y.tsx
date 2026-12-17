/**
 * Reusable accessible status, alert, progressbar, and live-announcer primitives
 * (WCAG 2.2 SC 4.1.3, SC 4.1.2, ARIA19, ARIA22, ARIA23, G108).
 */
import type { ReactNode, Ref } from "react";
import { useAnnouncerState } from "@/lib/announcer";
import { cn } from "@/lib/utils";

/**
 * Persistent visually hidden live regions mounted once in AppShell.
 * Dual alternating slots per channel guarantee repeated identical messages announce.
 */
export function LiveAnnouncer() {
  const { polite, assertive } = useAnnouncerState();
  return (
    <div className="sr-only" data-toki-announcer="">
      <div role="status" aria-live="polite" aria-atomic="true">
        {polite[0]}
      </div>
      <div role="status" aria-live="polite" aria-atomic="true">
        {polite[1]}
      </div>
      <div role="alert" aria-live="assertive" aria-atomic="true">
        {assertive[0]}
      </div>
      <div role="alert" aria-live="assertive" aria-atomic="true">
        {assertive[1]}
      </div>
    </div>
  );
}

type MessageTag = "div" | "p" | "span";

/** Polite status message (`role="status"`). Keep mounted before injecting text. */
export function StatusMessage({
  as = "div",
  srOnly,
  className,
  children,
  ref,
}: {
  as?: MessageTag;
  srOnly?: boolean;
  className?: string;
  children?: ReactNode;
  ref?: Ref<HTMLDivElement & HTMLParagraphElement & HTMLSpanElement>;
}) {
  const Tag = as;
  return (
    <Tag
      ref={ref as never}
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className={cn(srOnly && "sr-only", className)}
    >
      {children}
    </Tag>
  );
}

/** Assertive error/warning message (`role="alert"`). */
export function AlertMessage({
  as = "div",
  srOnly,
  className,
  children,
}: {
  as?: MessageTag;
  srOnly?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  const Tag = as;
  return (
    <Tag
      role="alert"
      aria-live="assertive"
      aria-atomic="true"
      className={cn(srOnly && "sr-only", className)}
    >
      {children}
    </Tag>
  );
}

/** Semantic progressbar (`role="progressbar"`) with clamped ARIA value attributes. */
export function AccessibleProgressBar({
  value,
  min = 0,
  max = 100,
  label,
  valueText,
  className,
  barClassName,
}: {
  value: number;
  min?: number;
  max?: number;
  label: string;
  valueText?: string;
  className?: string;
  barClassName?: string;
}) {
  const clamped = Math.max(min, Math.min(max, value));
  const pct = max > min ? ((clamped - min) / (max - min)) * 100 : 0;
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={clamped}
      aria-valuetext={valueText}
      className={cn("h-1.5 overflow-hidden rounded-full bg-surface-active", className)}
    >
      <div
        className={cn("h-full rounded-full bg-accent transition-[width] duration-300", barClassName)}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}
