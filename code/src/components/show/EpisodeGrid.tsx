/**
 * Episodes as tiles: click to play. Each says what it is — watched, up next,
 * airing on a date, or not out yet. Long shows split into 100-episode pages
 * with a "go to episode" box, so One Piece doesn't render 1,180 tiles.
 */

import { Check, Loader2, Play } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { cn } from "@/lib/utils";

const PAGE = 100;

function airDate(unix: number): string {
  return new Date(unix * 1000).toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

export function EpisodeGrid({
  episodes,
  watched,
  selected,
  playing,
  maxReleased,
  airing,
  busyEpisode,
  onPlay,
}: {
  episodes: number[];
  watched: number;
  /** The episode Play would start (next up, or the one picked). */
  selected: number;
  /** Episode on screen in the player right now, if any. */
  playing?: number | null;
  maxReleased: number;
  /** Episode → unix airing time, for announced episodes. */
  airing: Map<number, number>;
  /** Episode whose stream is being resolved. */
  busyEpisode?: number | null;
  onPlay: (ep: number) => void;
}) {
  const pages = Math.ceil(episodes.length / PAGE);
  const pageOf = useCallback(
    (ep: number) =>
      Math.min(pages - 1, Math.max(0, Math.floor((ep - 1) / PAGE))),
    [pages],
  );
  const [page, setPage] = useState(() => pageOf(selected));
  const [jump, setJump] = useState("");
  // Follow the selection across pages (e.g. after "Next episode").
  useEffect(() => setPage(pageOf(selected)), [selected, pageOf]);

  const shown = useMemo(
    () => episodes.slice(page * PAGE, page * PAGE + PAGE),
    [episodes, page],
  );

  return (
    <div className="space-y-3">
      {pages > 1 ? (
        <div className="flex flex-wrap items-center gap-2">
          <div
            className="-mx-1 flex min-w-0 flex-1 gap-1 overflow-x-auto px-1"
            role="tablist"
            aria-label="Episode range"
          >
            {Array.from({ length: pages }, (_, i) => {
              const from = i * PAGE + 1;
              const to = Math.min(episodes.length, (i + 1) * PAGE);
              return (
                <button
                  key={`${from}-${to}`}
                  type="button"
                  role="tab"
                  aria-selected={i === page}
                  onClick={() => setPage(i)}
                  className={cn(
                    "h-8 shrink-0 rounded-md px-2.5 text-xs font-medium tabular-nums transition-colors pointer-coarse:h-10",
                    i === page
                      ? "bg-accent/10 text-accent"
                      : "text-text-secondary hover:bg-surface-hover hover:text-text",
                  )}
                >
                  {from}–{to}
                </button>
              );
            })}
          </div>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const n = Number(jump);
              if (Number.isInteger(n) && n >= 1 && n <= episodes.length) {
                setPage(pageOf(n));
                setJump("");
                // Scroll the tile into view once its page renders.
                requestAnimationFrame(() =>
                  document
                    .getElementById(`episode-${n}`)
                    ?.scrollIntoView({ block: "center", behavior: "smooth" }),
                );
              }
            }}
          >
            <input
              value={jump}
              onChange={(e) => setJump(e.target.value.replace(/\D/g, ""))}
              inputMode="numeric"
              placeholder="Go to ep…"
              aria-label="Go to episode"
              className="h-8 w-28 rounded-md border border-border bg-surface px-2.5 text-[13px] text-text placeholder:text-text-muted pointer-coarse:h-10"
            />
          </form>
        </div>
      ) : null}

      <ol className="grid grid-cols-[repeat(auto-fill,minmax(128px,1fr))] gap-2">
        {shown.map((ep) => {
          const isWatched = ep <= watched;
          const released = ep <= maxReleased;
          const isNext = ep === selected;
          const isPlaying = ep === playing;
          const busy = ep === busyEpisode;
          const at = airing.get(ep);
          const state = isPlaying
            ? "Playing"
            : busy
              ? "Finding stream…"
              : !released
                ? at
                  ? airDate(at)
                  : "Not out yet"
                : isWatched
                  ? "Watched"
                  : isNext
                    ? "Up next"
                    : "";
          return (
            <li key={ep} id={`episode-${ep}`}>
              <button
                type="button"
                disabled={!released}
                onClick={() => onPlay(ep)}
                aria-label={
                  released
                    ? `Play episode ${ep}${isWatched ? " (watched)" : ""}`
                    : `Episode ${ep}: ${state}`
                }
                aria-current={isNext ? "true" : undefined}
                className={cn(
                  "group relative flex h-[68px] w-full flex-col justify-between rounded-lg border p-2.5 text-left transition-[background-color,border-color] duration-150",
                  isPlaying || isNext
                    ? "border-accent/50 bg-accent/10"
                    : isWatched
                      ? "border-border bg-surface/60 hover:bg-surface-hover"
                      : "border-border bg-surface hover:border-text-muted/30 hover:bg-surface-hover",
                  !released &&
                    "cursor-default border-dashed bg-transparent hover:bg-transparent",
                )}
              >
                <span className="flex items-center justify-between gap-2">
                  <span
                    className={cn(
                      "text-[11px] font-semibold uppercase tracking-wide",
                      isPlaying || isNext
                        ? "text-accent"
                        : released
                          ? "text-text-muted"
                          : "text-text-muted/70",
                    )}
                  >
                    Ep
                  </span>
                  {busy ? (
                    <Loader2
                      className="size-3.5 animate-spin text-accent"
                      aria-hidden
                    />
                  ) : isWatched ? (
                    <Check className="size-3.5 text-success" aria-hidden />
                  ) : released ? (
                    <Play
                      className={cn(
                        "size-3.5 fill-current transition-opacity",
                        isNext
                          ? "text-accent"
                          : "text-text-muted opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100 pointer-coarse:opacity-60",
                      )}
                      aria-hidden
                    />
                  ) : null}
                </span>
                <span className="flex items-baseline justify-between gap-2">
                  <span
                    className={cn(
                      "text-[20px] font-bold leading-none tabular-nums tracking-tight",
                      isPlaying || isNext
                        ? "text-text"
                        : isWatched
                          ? "text-text-muted"
                          : released
                            ? "text-text"
                            : "text-text-muted/70",
                    )}
                  >
                    {ep}
                  </span>
                  <span
                    className={cn(
                      "truncate text-[11px]",
                      isPlaying || isNext
                        ? "font-medium text-accent"
                        : isWatched
                          ? "text-success/90"
                          : "text-text-muted",
                    )}
                  >
                    {state}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
