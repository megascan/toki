/**
 * Home's discovery sections: "For you" (taste matches, from the animewatch
 * engine) and "Outside your usual" (well-rated shows in genres you rarely
 * watch). Both come from the same scan.
 */

import { Link } from "@tanstack/react-router";
import {
  ArrowRight,
  Compass,
  Info,
  Loader2,
  Radar,
  Shuffle,
} from "lucide-react";
import type { CSSProperties } from "react";
import { ExploreCard, PickCard } from "@/components/picks";
import { SectionHeading, Shelf } from "@/components/Shelf";
import { SynopsisProgress } from "@/components/TasteModel";
import {
  useBackfillPickTitles,
  useDiscover,
  useListedMap,
  useRunScan,
  useScanState,
  useVisiblePicks,
} from "@/lib/discover/hooks";
import type { ScanPhase } from "@/lib/discover/scan";
import { formatAllowed, usePrefs } from "@/lib/prefs";
import { formatTimeAgo } from "@/lib/time";

const PHASE_TEXT: Record<ScanPhase, string> = {
  taste: "Reading your taste…",
  candidates: "Scanning airing & upcoming…",
  learning: "Reading synopses…",
  ranking: "Ranking matches…",
  delivering: "Sending to Discord…",
};

const CARD = "w-[360px] max-w-[85cqw] shrink-0";

const SUBTITLE = "New and upcoming shows that match what you love";

const linkBtn =
  "inline-flex h-7 pointer-coarse:h-10 items-center gap-1 rounded-md px-2 text-xs font-medium text-text-secondary transition-colors duration-150 hover:bg-surface-hover hover:text-text";

export function ForYouSection({ i }: { i: number }) {
  const { data } = useDiscover();
  const run = useRunScan();
  const { running, phase, progress } = useScanState();
  useBackfillPickTitles();

  // "New" = found since you last opened the For you page; Home only reads the
  // mark (the page moves it), so the sidebar badge lasts until you look.
  const feed = useVisiblePicks();
  const picks = feed.picks.slice(0, 12);
  const last = data?.lastScan;
  const newCount = feed.newCount;

  const status =
    running && phase
      ? phase === "learning" && progress?.total
        ? `Reading synopses ${progress.done}/${progress.total}…`
        : PHASE_TEXT[phase]
      : last
        ? `Scanned ${formatTimeAgo(last.finishedAt)}`
        : "Never scanned";

  const actions = (
    <>
      <span
        className="mr-1 hidden text-xs text-text-muted @3xl:inline"
        role="status"
      >
        {status}
      </span>
      <button
        type="button"
        onClick={() => void run()}
        disabled={running}
        className={linkBtn}
      >
        {running ? (
          <Loader2 className="size-3.5 animate-spin" aria-hidden />
        ) : (
          <Radar className="size-3.5" aria-hidden />
        )}
        {running ? "Scanning" : "Scan"}
      </button>
      <Link to="/for-you" className={linkBtn}>
        See all{feed.picks.length > picks.length ? ` ${feed.picks.length}` : ""}
        <ArrowRight className="size-3.5" aria-hidden />
      </Link>
    </>
  );

  const title = (
    <span className="inline-flex items-center gap-2">
      <Compass className="size-4 text-accent" aria-hidden />
      For you
      {newCount > 0 ? (
        <span className="rounded bg-accent px-1.5 py-0.5 text-[10px] font-bold tabular-nums leading-none text-accent-fg">
          {newCount} new
        </span>
      ) : null}
    </span>
  );

  return (
    <div className="toki-rise space-y-3" style={{ "--i": i } as CSSProperties}>
      {picks.length ? (
        <Shelf title={title} subtitle={SUBTITLE} action={actions}>
          {picks.map((p) => (
            <div key={p.media.id} className={CARD}>
              <PickCard pick={p} isNew={p.foundAt > feed.seenAt} />
            </div>
          ))}
        </Shelf>
      ) : (
        <section className="space-y-3">
          <SectionHeading title={title} subtitle={SUBTITLE} action={actions} />
          <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-border bg-surface px-5 py-4">
            <p className="max-w-xl text-sm text-text-secondary">
              {running
                ? "Reading your list and checking what's airing and coming up…"
                : last
                  ? "Nothing new matched your taste in the last scan. Toki checks again daily."
                  : "Toki builds a taste profile from your list and checks what's airing and coming up for matches."}
            </p>
            {!running && !last ? (
              <button
                type="button"
                onClick={() => void run()}
                className="inline-flex h-9 items-center gap-2 rounded-md bg-accent px-4 text-sm font-semibold text-accent-fg hover:opacity-90"
              >
                <Radar className="size-4" aria-hidden />
                Find picks
              </button>
            ) : null}
          </div>
        </section>
      )}

      {running && phase === "learning" && progress?.total ? (
        <SynopsisProgress progress={progress} />
      ) : null}

      {last?.status === "error" && !running ? (
        <p
          className="rounded-md border border-error/40 bg-error/10 px-3 py-2 text-sm text-error"
          role="alert"
        >
          Last scan failed: {last.error}
        </p>
      ) : last?.error && !running ? (
        <p
          className="flex items-start gap-2 rounded-md border border-border bg-surface px-3 py-2 text-sm text-text-secondary"
          role="status"
        >
          <Info
            className="mt-0.5 size-4 shrink-0 text-text-muted"
            aria-hidden
          />
          {last.error}
        </p>
      ) : null}
    </div>
  );
}

export function OutsideUsualSection({ i }: { i: number }) {
  const { data } = useDiscover();
  const listed = useListedMap();
  const prefs = usePrefs();
  const picks = (data?.explore ?? []).filter(
    (p) => !listed.has(p.media.id) && formatAllowed(p.media.format, prefs),
  );
  if (!picks.length) return null;

  return (
    <div className="toki-rise" style={{ "--i": i } as CSSProperties}>
      <Shelf
        title={
          <span className="inline-flex items-center gap-2">
            <Shuffle className="size-4 text-info" aria-hidden />
            Outside your usual
          </span>
        }
        subtitle="Well-rated shows in genres you rarely watch"
      >
        {picks.map((p) => (
          <div key={p.media.id} className={CARD}>
            <ExploreCard pick={p} />
          </div>
        ))}
      </Shelf>
    </div>
  );
}
