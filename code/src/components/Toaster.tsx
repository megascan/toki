import { useEffect, useRef } from "react";
import { X } from "lucide-react";
import { dismissToast, pauseToast, resumeToast, useToasts, type Toast } from "@/lib/toast";
import { cn } from "@/lib/utils";

/** Bottom-centre stack; on a phone it sits above the tab bar. */
export function Toaster({ phone }: { phone: boolean }) {
  const toasts = useToasts();

  // Escape dismisses the newest toast when no modal dialog is capturing it.
  useEffect(() => {
    if (!toasts.length) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      const latest = toasts[toasts.length - 1];
      if (latest) dismissToast(latest.id);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toasts]);

  return (
    <div
      className={cn(
        "pointer-events-none fixed inset-x-0 z-[60] flex flex-col items-center gap-2 px-3",
        phone ? "bottom-[calc(env(safe-area-inset-bottom)+4.25rem)]" : "bottom-5",
      )}
      role="region"
      aria-label="Notifications"
    >
      {toasts.map((t) => (
        <ToastItem key={t.id} toast={t} />
      ))}
    </div>
  );
}

function ToastItem({ toast: t }: { toast: Toast }) {
  const hoveredRef = useRef(false);
  const focusedRef = useRef(false);
  const barRef = useRef<HTMLDivElement | null>(null);

  const hasTimer = t.durationMs !== null && t.remainingMs !== null;
  const isPaused = hasTimer && (t.paused || t.pinned);

  // Smoothly update the 2px countdown bar without React re-renders.
  useEffect(() => {
    const bar = barRef.current;
    if (!bar || !hasTimer || t.durationMs === null || t.remainingMs === null) return;
    const total = t.durationMs;
    const remaining = t.remainingMs;

    if (t.paused || t.pinned || t.startedAt === null) {
      const ratio = total > 0 ? Math.max(0, Math.min(1, remaining / total)) : 0;
      bar.style.transform = `scaleX(${ratio})`;
      return;
    }

    const startedAt = t.startedAt;
    let frame = 0;
    const tick = () => {
      const elapsed = Math.max(0, Date.now() - startedAt);
      const ratio = total > 0 ? Math.max(0, Math.min(1, (remaining - elapsed) / total)) : 0;
      bar.style.transform = `scaleX(${ratio})`;
      if (ratio > 0) {
        frame = window.requestAnimationFrame(tick);
      }
    };
    tick();
    return () => window.cancelAnimationFrame(frame);
  }, [hasTimer, t.durationMs, t.remainingMs, t.paused, t.pinned, t.startedAt]);

  return (
    <div
      className={cn(
        "toki-step-in pointer-events-auto relative max-w-md overflow-hidden rounded-xl border bg-surface-active text-[13px] shadow-2xl shadow-black/50",
        t.tone === "error" ? "border-error/40 text-error" : "border-border text-text",
      )}
      onPointerEnter={() => {
        hoveredRef.current = true;
        pauseToast(t.id);
      }}
      onPointerLeave={() => {
        hoveredRef.current = false;
        if (!focusedRef.current) resumeToast(t.id);
      }}
      onFocus={() => {
        focusedRef.current = true;
        pauseToast(t.id);
      }}
      onBlur={(e) => {
        if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
        focusedRef.current = false;
        if (!hoveredRef.current) resumeToast(t.id);
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          dismissToast(t.id);
        }
      }}
    >
      <div className="flex items-center gap-3 px-4 py-2.5 pr-2">
        <span className="min-w-0 flex-1 font-medium">{t.message}</span>
        {isPaused ? (
          <span className="shrink-0 text-[11px] text-text-muted">
            {t.pinned ? "Pinned" : "Paused"}
          </span>
        ) : null}
        {t.action ? (
          <button
            type="button"
            onClick={() => {
              t.action!.run();
              dismissToast(t.id);
            }}
            className="h-7 shrink-0 rounded-md px-2.5 text-xs font-semibold text-accent pointer-coarse:h-10 pointer-coarse:px-3.5 transition-colors hover:bg-accent/10 focus-visible:outline-2 focus-visible:outline-accent focus-visible:outline-offset-2"
          >
            {t.action.label}
          </button>
        ) : null}
        <button
          type="button"
          onClick={() => dismissToast(t.id)}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-text-muted pointer-coarse:size-10 transition-colors hover:bg-surface-hover hover:text-text"
          aria-label="Dismiss notification"
        >
          <X className="size-3.5" aria-hidden />
        </button>
      </div>
      {hasTimer ? (
        <div className="h-[2px] w-full bg-white/5" aria-hidden>
          <div
            ref={barRef}
            className={cn(
              "h-full w-full origin-left",
              t.tone === "error" ? "bg-error" : "bg-accent",
            )}
          />
        </div>
      ) : null}
    </div>
  );
}
