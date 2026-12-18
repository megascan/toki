import { Check, ChevronLeft, ChevronRight, Settings2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { TOUCH_QUERY, useMediaQuery } from "@/lib/media-query";
import { cn } from "@/lib/utils";

export const QUALITIES = [
  { value: "best", label: "Best" },
  { value: "1080", label: "1080p" },
  { value: "720", label: "720p" },
  { value: "480", label: "480p" },
  { value: "360", label: "360p" },
] as const;

const SPEEDS = [0.75, 1, 1.25, 1.5, 2] as const;

export type PlaybackSettings = {
  quality: string;
  /** What the provider actually served, e.g. "1080" (shown next to "Best"). */
  qualityLabel?: string | null;
  onQuality: (q: string) => void;
  dub: boolean;
  onDub: (dub: boolean) => void;
  autoSkip: boolean;
  onAutoSkip: (on: boolean) => void;
};

type Props = PlaybackSettings & {
  /** Player only — the idle stage has nothing to speed up. */
  speed?: number;
  onSpeed?: (r: number) => void;
  /** One line about AniSkip data for this episode. */
  skipStatus?: string | null;
  disabled?: boolean;
  /** "icon" = gear in the player bar; "pill" = summary chip on the idle stage. */
  variant: "icon" | "pill";
  onOpenChange?: (open: boolean) => void;
};

type View = "main" | "quality" | "audio" | "speed";

function qualityText(quality: string, label?: string | null) {
  const q = QUALITIES.find((x) => x.value === quality)?.label ?? quality;
  return quality === "best" && label ? `Best · ${label}p` : q;
}

const speedText = (r: number) => (r === 1 ? "Normal" : `${r}×`);

/**
 * Quality / audio / speed / auto-skip in one popover, opening upward
 * (the player bar and idle stage both sit at the bottom of the stage).
 * On touch devices it's a bottom sheet instead: a phone-sized player is too
 * short to hold the popover, and sheet rows are thumb-sized.
 */
export function PlaybackMenu({
  quality,
  qualityLabel,
  onQuality,
  dub,
  onDub,
  autoSkip,
  onAutoSkip,
  speed,
  onSpeed,
  skipStatus,
  disabled,
  variant,
  onOpenChange,
}: Props) {
  const [open, setOpenState] = useState(false);
  const [view, setView] = useState<View>("main");
  const sheet = useMediaQuery(TOUCH_QUERY);

  const setOpen = useCallback(
    (next: boolean) => {
      setOpenState(next);
      setView("main");
      onOpenChange?.(next);
    },
    [onOpenChange],
  );

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!(e.target as HTMLElement).closest("[data-playback-menu]"))
        setOpen(false);
    };
    // Capture phase so Escape closes the menu before the player sees it (fullscreen exit).
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopImmediatePropagation();
      if (view === "main") setOpen(false);
      else setView("main");
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [open, view, setOpen]);

  const pick = (fn: () => void) => {
    fn();
    setView("main");
  };

  return (
    <div className="relative" data-playback-menu>
      {variant === "icon" ? (
        <button
          type="button"
          onClick={() => setOpen(!open)}
          disabled={disabled}
          title="Playback settings"
          aria-label="Playback settings"
          aria-expanded={open}
          className={cn(
            "flex h-9 min-w-9 items-center justify-center rounded-md px-1.5 text-text/90 transition-colors hover:bg-white/10 hover:text-text disabled:opacity-50",
            open && "bg-white/10 text-text",
          )}
        >
          <Settings2 className="size-5" aria-hidden />
        </button>
      ) : (
        <button
          type="button"
          onClick={() => setOpen(!open)}
          disabled={disabled}
          aria-label="Playback settings"
          aria-expanded={open}
          className="flex h-8 items-center gap-1.5 rounded-md bg-black/45 px-2.5 text-[11px] font-medium text-text-secondary ring-1 ring-white/10 backdrop-blur-sm transition-colors hover:bg-black/65 hover:text-text disabled:opacity-50"
        >
          <Settings2 className="size-3.5" aria-hidden />
          {qualityText(quality, qualityLabel)} · {dub ? "Dub" : "Sub"}
          {autoSkip ? " · Auto-skip" : ""}
        </button>
      )}

      {open && sheet ? (
        <div
          className="fixed inset-0 z-[79] bg-black/50"
          onClick={() => setOpen(false)}
          aria-hidden
        />
      ) : null}
      {open ? (
        <div
          role="menu"
          className={cn(
            "toki-step-in overflow-hidden border-white/10 shadow-2xl backdrop-blur-md",
            sheet
              ? // Fixed to the viewport so a short inline player can't clip it.
                "fixed inset-x-0 bottom-0 z-[80] mx-auto max-h-[75dvh] max-w-lg overflow-y-auto rounded-t-2xl border-t bg-black/95 pb-[max(0.5rem,env(safe-area-inset-bottom))] text-[15px] [&_button]:min-h-12"
              : "absolute bottom-full right-0 z-20 mb-2 w-64 rounded-lg border bg-black/85 py-1 text-[13px]",
          )}
        >
          {sheet ? (
            <div
              className="mx-auto mb-1 mt-2 h-1 w-10 rounded-full bg-white/25"
              aria-hidden
            />
          ) : null}
          {view === "main" ? (
            <>
              <Row
                label="Quality"
                value={qualityText(quality, qualityLabel)}
                onClick={() => setView("quality")}
              />
              <Row
                label="Audio"
                value={dub ? "Dub" : "Sub"}
                onClick={() => setView("audio")}
              />
              {speed != null && onSpeed ? (
                <Row
                  label="Speed"
                  value={speedText(speed)}
                  onClick={() => setView("speed")}
                />
              ) : null}
              <button
                type="button"
                role="menuitemcheckbox"
                aria-checked={autoSkip}
                onClick={() => onAutoSkip(!autoSkip)}
                className="flex w-full items-center justify-between px-3 py-2 text-left text-text hover:bg-white/10"
              >
                Auto-skip intro & credits
                <span
                  className={cn(
                    "relative h-[18px] w-8 shrink-0 rounded-full transition-colors duration-150",
                    autoSkip ? "bg-accent" : "bg-white/20",
                  )}
                  aria-hidden
                >
                  <span
                    className={cn(
                      "absolute top-[2px] size-[14px] rounded-full bg-white transition-transform duration-150",
                      autoSkip ? "translate-x-[16px]" : "translate-x-[2px]",
                    )}
                  />
                </span>
              </button>
              {skipStatus ? (
                <p className="border-t border-white/10 px-3 pb-1.5 pt-2 text-[11px] leading-snug text-text-muted">
                  {skipStatus}
                </p>
              ) : null}
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={() => setView("main")}
                className="mb-1 flex w-full items-center gap-1.5 border-b border-white/10 px-2 py-2 text-left font-medium text-text hover:bg-white/10"
              >
                <ChevronLeft className="size-4" aria-hidden />
                {view === "quality"
                  ? "Quality"
                  : view === "audio"
                    ? "Audio"
                    : "Speed"}
              </button>
              {view === "quality"
                ? QUALITIES.map((q) => (
                    <Option
                      key={q.value}
                      label={
                        q.value === "best" && qualityLabel
                          ? `Best · ${qualityLabel}p`
                          : q.label
                      }
                      selected={quality === q.value}
                      onClick={() => pick(() => onQuality(q.value))}
                    />
                  ))
                : view === "audio"
                  ? ([false, true] as const).map((d) => (
                      <Option
                        key={String(d)}
                        label={d ? "Dub" : "Sub"}
                        hint={
                          d
                            ? "English audio when available"
                            : "Original audio + subtitles"
                        }
                        selected={dub === d}
                        onClick={() => pick(() => onDub(d))}
                      />
                    ))
                  : SPEEDS.map((r) => (
                      <Option
                        key={r}
                        label={speedText(r)}
                        selected={speed === r}
                        onClick={() => pick(() => onSpeed?.(r))}
                      />
                    ))}
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}

function Row({
  label,
  value,
  onClick,
}: {
  label: string;
  value: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      onClick={onClick}
      className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-text hover:bg-white/10"
    >
      {label}
      <span className="flex items-center gap-1 text-text-secondary">
        {value}
        <ChevronRight className="size-3.5" aria-hidden />
      </span>
    </button>
  );
}

function Option({
  label,
  hint,
  selected,
  onClick,
}: {
  label: string;
  hint?: string;
  selected: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={selected}
      onClick={onClick}
      className="flex w-full items-center gap-2.5 px-3 py-1.5 text-left hover:bg-white/10"
    >
      <Check
        className={cn(
          "size-3.5 shrink-0",
          selected ? "text-accent" : "invisible",
        )}
        aria-hidden
      />
      <span className="min-w-0">
        <span className={selected ? "text-text" : "text-text-secondary"}>
          {label}
        </span>
        {hint ? (
          <span className="block text-[11px] text-text-muted">{hint}</span>
        ) : null}
      </span>
    </button>
  );
}
