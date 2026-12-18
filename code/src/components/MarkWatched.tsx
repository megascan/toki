/**
 * "Mark the next episode watched" — the quick action on cards and list rows.
 * Says which episode it marks ("✓ Ep 4"), flashes "Watched" when it lands,
 * and confirms with a toast that can undo it (design.md §29, §33).
 */
import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { Check } from "lucide-react";
import { mediaDisplayTitle } from "@/lib/anilist/api";
import { useBumpProgress, useSaveListEntry } from "@/lib/anilist/hooks";
import type { MediaListEntry } from "@/lib/anilist/types";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";

/** +1 episode with a confirming toast and Undo. Resolves true when it saved. */
export function useMarkWatched() {
  const { bump } = useBumpProgress();
  const save = useSaveListEntry();
  return useCallback(
    async (entry: MediaListEntry): Promise<boolean> => {
      const title = mediaDisplayTitle(entry.media);
      const ep = entry.progress + 1;
      const finishing = entry.media.episodes != null && ep >= entry.media.episodes;
      const before = { id: entry.id, mediaId: entry.mediaId, progress: entry.progress, status: entry.status };
      try {
        await bump(entry);
        toast(finishing ? `Finished ${title}. Nice!` : `Marked episode ${ep} of ${title} watched.`, {
          action: { label: "Undo", run: () => void save.mutateAsync(before) },
        });
        return true;
      } catch (e) {
        toast(e instanceof Error && e.message ? `Couldn't update your list: ${e.message}` : "Couldn't update your list.", {
          tone: "error",
        });
        return false;
      }
    },
    [bump, save],
  );
}

/** Can this entry take a quick "next episode"? (Watching / rewatching, not finished.) */
export function canMarkNext(entry: MediaListEntry): boolean {
  const inProgress = entry.status === "CURRENT" || entry.status === "REPEATING";
  return inProgress && (entry.media.episodes == null || entry.progress < entry.media.episodes);
}

const FLASH_MS = 1100;

export function MarkWatchedButton({ entry, className }: { entry: MediaListEntry; className?: string }) {
  const mark = useMarkWatched();
  const [state, setState] = useState<"idle" | "saving" | "done">("idle");
  const [markedEp, setMarkedEp] = useState<number | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const next = entry.progress + 1;
  const showTitle = mediaDisplayTitle(entry.media);

  async function onClick(e: MouseEvent) {
    // Cards are links; this button must not open the show.
    e.preventDefault();
    e.stopPropagation();
    if (state === "saving") return;
    setState("saving");
    const targetEp = next;
    const ok = await mark(entry);
    if (ok) {
      setMarkedEp(targetEp);
      setState("done");
      timer.current = window.setTimeout(() => {
        setState("idle");
        setMarkedEp(null);
      }, FLASH_MS);
    } else {
      setState("idle");
    }
  }

  const done = state === "done";
  return (
    <button
      type="button"
      onClick={(e) => void onClick(e)}
      title={done ? `Marked episode ${markedEp ?? next} watched` : `Mark episode ${next} watched`}
      className={cn(
        "toki-hit inline-flex h-6 shrink-0 items-center gap-1 rounded-md border px-1.5 text-[11px] pointer-coarse:h-9 pointer-coarse:px-2.5 pointer-coarse:text-xs font-semibold tabular-nums transition-[color,background-color,border-color,transform] duration-150 active:scale-95",
        done
          ? "border-accent bg-accent text-accent-fg"
          : "border-border bg-surface text-text-secondary hover:border-accent/50 hover:bg-accent/10 hover:text-accent",
        state === "saving" && "opacity-70",
        className,
      )}
    >
      <Check className={cn("size-3", done && "toki-step-in")} strokeWidth={done ? 3 : 2.5} aria-hidden />
      {done ? (
        <>
          Watched<span className="sr-only">, episode {markedEp ?? next} of {showTitle}</span>
        </>
      ) : (
        <>
          Ep {next}
          <span className="sr-only">, mark watched for {showTitle}</span>
        </>
      )}
    </button>
  );
}
