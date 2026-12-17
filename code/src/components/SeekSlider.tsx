import { useRef, useState, type KeyboardEvent } from "react";
import type { SkipKind, SkipSegment } from "@/lib/player/aniskip";
import { computeSeekTarget, formatTime } from "@/lib/player/seek";
import { cn } from "@/lib/utils";

export { computeSeekTarget, formatTime };

const SKIPPABLE_LABEL: Record<SkipKind, string> = {
  intro: "intro (skippable)",
  credits: "credits (skippable)",
  recap: "recap (skippable)",
};

export type SeekSliderProps = {
  value: number;
  duration: number;
  bufferedEnd?: number;
  segments?: SkipSegment[];
  touchUI?: boolean;
  ariaLabel?: string;
  onSeek: (time: number) => void;
  onScrubChange?: (time: number | null) => void;
  className?: string;
};

/**
 * Accessible video timeline slider with pointer scrubbing, AniSkip segment
 * markers, and full keyboard support (Arrow keys, Shift+Arrow, PageUp/Down,
 * Home, End) with a high-contrast :focus-visible thumb and tooltip.
 */
export function SeekSlider({
  value,
  duration,
  bufferedEnd = 0,
  segments = [],
  touchUI = false,
  ariaLabel = "Seek",
  onSeek,
  onScrubChange,
  className,
}: SeekSliderProps) {
  const seekRef = useRef<HTMLDivElement | null>(null);
  const [scrub, setScrubState] = useState<number | null>(null);
  const [hover, setHover] = useState<{ x: number; t: number } | null>(null);
  const [focusVisible, setFocusVisible] = useState(false);

  const setScrub = (next: number | null) => {
    setScrubState(next);
    onScrubChange?.(next);
  };

  const timeAt = (clientX: number) => {
    const el = seekRef.current;
    if (!el || duration <= 0) return { x: 0, t: 0 };
    const r = el.getBoundingClientRect();
    const x = Math.max(0, Math.min(r.width, clientX - r.left));
    return { x, t: (x / r.width) * duration };
  };

  const shown = scrub ?? value;
  const pct = (t: number) => (duration > 0 ? `${Math.min(100, Math.max(0, (t / duration) * 100))}%` : "0%");
  const tooltipTime = hover ? (scrub ?? hover.t) : shown;
  const tooltipSegment = segments.find((s) => tooltipTime >= s.start && tooltipTime < s.end) ?? null;

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const target = computeSeekTarget(e.key, e.shiftKey, shown, duration);
    if (target === null) return;
    e.preventDefault();
    e.stopPropagation();
    setFocusVisible(true);
    if (duration > 0) onSeek(target);
  };

  return (
    <div
      ref={seekRef}
      role="slider"
      tabIndex={0}
      aria-label={ariaLabel}
      aria-valuemin={0}
      aria-valuemax={Math.round(duration)}
      aria-valuenow={Math.round(shown)}
      aria-valuetext={`${formatTime(shown)} of ${formatTime(duration)}`}
      // touch-none: dragging the bar scrubs instead of scrolling the page.
      className={cn(
        "group/seek relative flex cursor-pointer touch-none items-center focus-visible:outline-none",
        touchUI ? "h-8" : "h-4",
        className,
      )}
      onFocus={(e) => setFocusVisible(e.currentTarget.matches(":focus-visible"))}
      onBlur={() => setFocusVisible(false)}
      onKeyDown={onKeyDown}
      onPointerDown={(e) => {
        if (duration <= 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        setScrub(timeAt(e.clientX).t);
      }}
      onPointerMove={(e) => {
        const h = timeAt(e.clientX);
        setHover(h);
        if (scrub !== null) setScrub(h.t);
      }}
      onPointerUp={(e) => {
        // Touch has no hover: the time bubble is only for the duration of the drag.
        if (e.pointerType !== "mouse") setHover(null);
        if (scrub === null) return;
        onSeek(timeAt(e.clientX).t);
        setScrub(null);
      }}
      onPointerCancel={() => {
        setScrub(null);
        setHover(null);
      }}
      onPointerLeave={() => setHover(null)}
    >
      <div
        className={cn(
          "relative w-full overflow-hidden rounded-full bg-white/20 transition-[height] duration-150",
          touchUI ? "h-1.5" : "h-1 group-hover/seek:h-1.5 group-focus-visible/seek:h-1.5",
        )}
      >
        <div className="absolute inset-y-0 left-0 bg-white/30" style={{ width: pct(bufferedEnd) }} />
        <div className="absolute inset-y-0 left-0 bg-accent" style={{ width: pct(shown) }} />
        {/* Skippable ranges sit on top so they stay visible once played. */}
        {segments.map((s) => (
          <div
            key={s.id}
            className="absolute inset-y-0 border-x border-black/70 bg-info/75"
            style={{ left: pct(s.start), width: `calc(${pct(s.end)} - ${pct(s.start)})` }}
          />
        ))}
      </div>
      {segments.map((s) =>
        duration > 0 && (s.end - s.start) / duration > 0.035 ? (
          <span
            key={s.id}
            className="pointer-events-none absolute bottom-full mb-0.5 text-[10px] font-semibold uppercase tracking-wide text-info"
            // Right-half segments (credits) hang off their end so the label isn't clipped.
            style={
              s.start > duration / 2
                ? { right: `calc(100% - ${pct(s.end)})` }
                : { left: pct(s.start) }
            }
          >
            {s.kind}
          </span>
        ) : null,
      )}
      <div
        data-seek-thumb
        className={cn(
          "pointer-events-none absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent shadow transition-transform duration-150",
          "group-focus-visible/seek:ring-2 group-focus-visible/seek:ring-accent group-focus-visible/seek:ring-offset-2 group-focus-visible/seek:ring-offset-black",
          scrub !== null || touchUI
            ? "scale-100"
            : "scale-0 group-hover/seek:scale-100 group-focus-visible/seek:scale-100",
          touchUI && (scrub !== null ? "size-5" : "size-3.5"),
        )}
        style={{ left: pct(shown) }}
      />
      {(hover || focusVisible) && duration > 0 ? (
        <div
          className="pointer-events-none absolute bottom-5 -translate-x-1/2 whitespace-nowrap rounded border border-white/15 bg-bg/95 px-1.5 py-0.5 text-[11px] font-medium tabular-nums text-text shadow-lg"
          style={{ left: hover ? hover.x : pct(shown) }}
        >
          {formatTime(tooltipTime)}
          {tooltipSegment ? (
            <span className="text-info"> · {SKIPPABLE_LABEL[tooltipSegment.kind]}</span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
