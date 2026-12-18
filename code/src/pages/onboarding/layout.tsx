/**
 * Shared frame for onboarding and the setup catch-up: step column with an
 * optional progress bar, trending-cover wall on the right.
 */
import type { ReactNode } from "react";
import tokiMark from "@/assets/toki.svg";
import { Img } from "@/components/Img";
import { useTrendingCovers } from "@/lib/anilist/hooks";
import { cn } from "@/lib/utils";
import { StepProgress } from "./ui";

export function OnboardingLayout({
  stepKey,
  progress,
  footer = "Toki is free and open source — no Toki account, ever.",
  children,
}: {
  /** Remounts the step (entrance animation + heading focus) when it changes. */
  stepKey: string;
  progress?: { current: number; total: number; onBack?: () => void } | null;
  footer?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="grid h-full min-h-0 bg-bg text-text lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
      <div className="flex min-h-0 flex-col overflow-y-auto px-6 py-6 sm:px-10">
        <div className="mx-auto flex w-full max-w-md flex-1 flex-col">
          <div className="h-8">
            {progress ? <StepProgress {...progress} /> : null}
          </div>

          <main className="flex flex-1 flex-col justify-center py-10">
            <div key={stepKey}>{children}</div>
          </main>

          <p className="text-xs text-text-muted">{footer}</p>
        </div>
      </div>

      <CoverMosaic />
    </div>
  );
}

/** Trending artwork — the colour comes from the anime, not the UI. */
function CoverMosaic() {
  const { data } = useTrendingCovers();
  const covers = (data ?? []).filter((m) => m.coverImage.large);
  // Three columns, middle one offset so it reads as a wall rather than a grid.
  const columns = [0, 1, 2].map((c) => ({
    id: `mosaic-col-${c}`,
    offset: c === 1,
    items: covers.filter((_, i) => i % 3 === c),
  }));

  return (
    <aside
      className="relative hidden overflow-hidden border-l border-border bg-nav lg:block"
      aria-hidden
    >
      {covers.length ? (
        <>
          <div className="absolute inset-0 grid grid-cols-3 gap-3 p-3">
            {columns.map((col) => (
              <div
                key={col.id}
                className={cn("flex flex-col gap-3", col.offset && "-mt-24")}
              >
                {col.items.map((m) => (
                  <MosaicCover key={m.id} src={m.coverImage.large!} />
                ))}
              </div>
            ))}
          </div>
          {/* Fade into the step column + calm the wall down so the step stays the focal point. */}
          <div className="absolute inset-0 bg-bg/35" />
          <div className="absolute inset-y-0 left-0 w-32 bg-gradient-to-r from-bg to-transparent" />
          <div className="absolute inset-x-0 bottom-0 h-40 bg-gradient-to-t from-bg to-transparent" />
          <div className="absolute bottom-5 right-5 rounded-md bg-bg/80 px-2.5 py-1 text-[11px] font-medium text-text-secondary ring-1 ring-border">
            Trending on AniList right now
          </div>
        </>
      ) : (
        <div className="flex h-full items-center justify-center">
          <img
            src={tokiMark}
            alt=""
            draggable={false}
            className="size-24 opacity-20"
          />
        </div>
      )}
    </aside>
  );
}

function MosaicCover({ src }: { src: string }) {
  return (
    <div className="opacity-90">
      <Img
        src={src}
        loading="lazy"
        className="aspect-[2/3] w-full rounded-lg object-cover"
      />
    </div>
  );
}
