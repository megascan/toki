import { Link, useRouterState } from "@tanstack/react-router";
import { ArrowRight, Wand2, X } from "lucide-react";
import { useState } from "react";
import { missingSteps } from "@/lib/setup";

/**
 * Home nudge while setup steps are still missing (e.g. after "Not now").
 * Hides itself once everything's done; the close button hides it for this
 * session only — it comes back until setup is finished.
 */
let hiddenThisSession = false;

export function SetupBanner() {
  const [hidden, setHidden] = useState(hiddenThisSession);
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const missing = missingSteps();
  if (hidden || !missing.length) return null;

  return (
    <div
      className="flex flex-wrap items-center gap-3 rounded-lg border border-accent/30 bg-accent/5 px-4 py-3"
      role="status"
    >
      <Wand2 className="size-4 shrink-0 text-accent" aria-hidden />
      <p className="min-w-0 flex-1 text-sm text-text-secondary">
        <span className="font-semibold text-text">Finish setting up Toki</span>
        {" · "}
        {missing.length === 1
          ? `New: ${missing[0].title}`
          : `${missing.length} new things to set up`}
      </p>
      <Link
        to="/setup"
        search={{ from: pathname }}
        className="inline-flex h-8 pointer-coarse:h-10 items-center gap-1.5 rounded-md bg-accent px-3 text-xs font-semibold text-accent-fg hover:opacity-90"
      >
        Set up
        <ArrowRight className="size-3.5" aria-hidden />
      </Link>
      <button
        type="button"
        onClick={() => {
          hiddenThisSession = true;
          setHidden(true);
        }}
        className="flex size-8 pointer-coarse:size-10 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-surface-hover hover:text-text"
        aria-label="Hide for now"
      >
        <X className="size-4" aria-hidden />
      </button>
    </div>
  );
}
