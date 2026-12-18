import { CloudOff, RefreshCw } from "lucide-react";
import { useState } from "react";
import { formatTimeAgo } from "@/lib/time";
import { cn } from "@/lib/utils";

/**
 * Shown while the list comes from the local cache because AniList can't be
 * reached. Neutral, not a warning: everything still works from the last sync,
 * so it informs and offers a retry rather than alarming.
 */
export function OfflineNotice({
  cachedAt,
  retrying,
  onRetry,
}: {
  /** Epoch ms of the last sync (0 / null when unknown). */
  cachedAt: number | null;
  retrying: boolean;
  onRetry: () => Promise<unknown>;
}) {
  // A failed retry returns almost instantly; hold the spinner long enough to see that it tried.
  const [held, setHeld] = useState(false);
  const busy = retrying || held;
  async function retry() {
    setHeld(true);
    await Promise.all([
      onRetry().catch(() => undefined),
      new Promise((r) => setTimeout(r, 600)),
    ]);
    setHeld(false);
  }

  return (
    <div
      className="toki-step-in flex items-center gap-3 rounded-lg border border-border bg-surface py-2.5 pl-2.5 pr-3"
      role="status"
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-surface-active text-text-secondary">
        <CloudOff className="size-[18px]" aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold text-text">Can't reach AniList</p>
        <p className="truncate text-[13px] text-text-secondary">
          Showing your list from the last sync
          {cachedAt ? `, ${formatTimeAgo(cachedAt / 1000)}` : ""}.
        </p>
      </div>
      <button
        type="button"
        onClick={() => void retry()}
        disabled={busy}
        className="inline-flex h-8 pointer-coarse:h-10 shrink-0 items-center gap-1.5 rounded-md border border-border bg-surface-hover px-3 text-xs font-medium text-text transition-colors hover:bg-surface-active disabled:opacity-60"
      >
        <RefreshCw
          className={cn("size-3.5", busy && "animate-spin")}
          aria-hidden
        />
        {busy ? "Trying…" : "Try again"}
      </button>
    </div>
  );
}
