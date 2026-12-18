import { X } from "lucide-react";
import { dismissToast, useToasts } from "@/lib/toast";
import { cn } from "@/lib/utils";

/** Bottom-centre stack; on a phone it sits above the tab bar. */
export function Toaster({ phone }: { phone: boolean }) {
  const toasts = useToasts();
  return (
    <div
      className={cn(
        "pointer-events-none fixed inset-x-0 z-[60] flex flex-col items-center gap-2 px-3",
        phone
          ? "bottom-[calc(env(safe-area-inset-bottom)+4.25rem)]"
          : "bottom-5",
      )}
      role="status"
      aria-live="polite"
    >
      {toasts.map((t) => (
        <div
          key={t.id}
          className={cn(
            "toki-step-in pointer-events-auto flex max-w-md items-center gap-3 rounded-lg border bg-surface-active py-2 pl-3.5 pr-1.5 text-[13px] shadow-xl shadow-black/40",
            t.tone === "error"
              ? "border-error/40 text-error"
              : "border-border text-text",
          )}
        >
          <span className="min-w-0 flex-1">{t.message}</span>
          {t.action ? (
            <button
              type="button"
              onClick={() => {
                t.action!.run();
                dismissToast(t.id);
              }}
              className="h-7 shrink-0 rounded-md px-2.5 text-[13px] font-semibold text-accent pointer-coarse:h-10 pointer-coarse:px-3.5 transition-colors hover:bg-accent/10"
            >
              {t.action.label}
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => dismissToast(t.id)}
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-text-muted pointer-coarse:size-10 transition-colors hover:bg-surface-hover hover:text-text"
            aria-label="Dismiss"
          >
            <X className="size-3.5" aria-hidden />
          </button>
        </div>
      ))}
    </div>
  );
}
