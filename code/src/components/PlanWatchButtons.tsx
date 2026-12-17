import { Play, Plus } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * The "Plan / Watch" pair on discovery and search cards. One component so the
 * two buttons always match: same height, same padding, same width, each with
 * an icon. `stretch` fills the row (poster tiles); otherwise they sit side by
 * side at a fixed equal width.
 */
export function PlanWatchButtons({
  title,
  pending,
  onAdd,
  stretch = false,
  className,
}: {
  title: string;
  pending?: boolean;
  onAdd: (status: "PLANNING" | "CURRENT") => void;
  stretch?: boolean;
  className?: string;
}) {
  const base = cn(
    "inline-flex h-8 items-center justify-center gap-1.5 rounded-md px-3 text-xs font-semibold transition-[opacity,background-color,color,border-color] duration-150 disabled:opacity-50 pointer-coarse:h-10",
    stretch ? "min-w-0" : "w-[4.75rem]",
  );
  return (
    <div
      className={cn(
        stretch ? "grid grid-cols-2 gap-1.5" : "flex items-center gap-1.5",
        className,
      )}
    >
      <button
        type="button"
        disabled={pending}
        onClick={() => onAdd("PLANNING")}
        aria-label={`Add ${title} to Plan to Watch`}
        className={cn(
          base,
          "border border-border bg-surface text-text-secondary hover:border-text-muted/40 hover:bg-surface-hover hover:text-text",
        )}
      >
        <Plus className="size-3.5 shrink-0" aria-hidden />
        Plan
      </button>
      <button
        type="button"
        disabled={pending}
        onClick={() => onAdd("CURRENT")}
        aria-label={`Start watching ${title}`}
        // Same box as Plan: the transparent border keeps the heights identical.
        className={cn(
          base,
          "border border-transparent bg-accent text-accent-fg hover:opacity-90",
        )}
      >
        <Play className="size-3 shrink-0 fill-current" aria-hidden />
        Watch
      </button>
    </div>
  );
}
