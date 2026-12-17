/**
 * For you, as a page: every pick the taste scout has found (not just the Home
 * strip), why each one matches, the shows outside your usual genres, and the
 * taste profile behind it all. Opening it marks the feed seen.
 */

import { Link } from "@tanstack/react-router";
import {
  Compass,
  Gem,
  Loader2,
  Pickaxe,
  Play,
  Plus,
  Radar,
  Shuffle,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useAnimeHoverCard } from "@/components/AnimeHoverCard";
import { animeTarget } from "@/components/AnimeMenu";
import { Cover } from "@/components/anime";
import { Img } from "@/components/Img";
import { PlanWatchButtons } from "@/components/PlanWatchButtons";
import { TasteProfile } from "@/components/picks";
import { SectionHeading } from "@/components/Shelf";
import { SynopsisProgress } from "@/components/TasteModel";
import { mediaDisplayTitle } from "@/lib/anilist/api";
import { seasonLabel } from "@/lib/anilist/browse";
import { useDeleteListEntry, useSaveListEntry } from "@/lib/anilist/hooks";
import type { MediaListStatus } from "@/lib/anilist/types";
import { type DeepPick, useDeepDive } from "@/lib/discover/deep";
import { mediaStatusLabel } from "@/lib/discover/discord";
import { reasonText } from "@/lib/discover/explore";
import {
  useBackfillPickTitles,
  useDiscover,
  useDismissPick,
  useListedMap,
  useMarkPicksSeen,
  useRunScan,
  useScanState,
  useVisiblePicks,
} from "@/lib/discover/hooks";
import type { ScanPhase } from "@/lib/discover/scan";
import type { ExplorePick, Pick, PickMedia } from "@/lib/discover/store";
import { formatTimeAgo, formatTimeUntil } from "@/lib/time";
import { toast } from "@/lib/toast";
import { cn, statusLabel } from "@/lib/utils";

const PAGE = "mx-auto w-full max-w-[1440px] px-6 @5xl:px-8";

const PHASE_TEXT: Record<ScanPhase, string> = {
  taste: "Reading your taste…",
  candidates: "Scanning airing & upcoming…",
  learning: "Reading synopses…",
  ranking: "Ranking matches…",
  delivering: "Sending to Discord…",
};

type Filter = "all" | "new" | "airing" | "upcoming";
type Sort = "match" | "newest" | "soonest";

export function ForYouPage() {
  const { data, isLoading } = useDiscover();
  const { picks, explore } = useVisiblePicks();
  const seenBefore = useMarkPicksSeen();
  useBackfillPickTitles();
  const run = useRunScan();
  const { running, phase, progress } = useScanState();
  const [filter, setFilter] = useState<Filter>("all");
  const [sort, setSort] = useState<Sort>("match");

  const isNew = useCallback(
    (p: Pick) => seenBefore !== null && p.foundAt > seenBefore,
    [seenBefore],
  );
  const newCount = picks.filter(isNew).length;
  const maxScore = Math.max(1, ...picks.map((p) => p.score));

  const shown = useMemo(() => {
    const list = picks.filter((p) =>
      filter === "new"
        ? isNew(p)
        : filter === "airing"
          ? p.media.status === "RELEASING"
          : filter === "upcoming"
            ? p.media.status === "NOT_YET_RELEASED"
            : true,
    );
    const at = (p: Pick) => p.media.nextAiringEpisode?.airingAt ?? Infinity;
    return [...list].sort((a, b) =>
      sort === "newest"
        ? b.foundAt - a.foundAt
        : sort === "soonest"
          ? at(a) - at(b)
          : b.score - a.score,
    );
  }, [picks, filter, sort, isNew]);

  // Top pick: the best match from the latest scan (else the best overall).
  const latestScan = Math.max(0, ...picks.map((p) => p.scanId));
  const top =
    [...picks]
      .filter((p) => p.scanId === latestScan)
      .sort((a, b) => b.score - a.score)[0] ??
    [...picks].sort((a, b) => b.score - a.score)[0];

  const last = data?.lastScan;
  const status =
    running && phase
      ? phase === "learning" && progress?.total
        ? `Reading synopses ${progress.done}/${progress.total}…`
        : PHASE_TEXT[phase]
      : last
        ? `Scanned ${formatTimeAgo(last.finishedAt)} · checks again daily`
        : "Never scanned";

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className={cn(PAGE, "space-y-10 pb-12 pt-6")}>
        <header className="toki-rise flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
          <div className="min-w-0">
            <h1 className="flex items-center gap-2.5 text-[28px] font-semibold leading-tight tracking-tight text-text">
              <Sparkles className="size-6 text-accent" aria-hidden />
              For you
            </h1>
            <p className="mt-1 text-sm text-text-secondary">
              {picks.length
                ? `${picks.length} new and upcoming shows that match your taste${newCount ? ` · ${newCount} new since your last visit` : ""}`
                : "New and upcoming shows matched to what you've loved."}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <span className="mr-1 text-xs text-text-muted" role="status">
              {status}
            </span>
            <button
              type="button"
              onClick={() => void run()}
              disabled={running}
              className="inline-flex h-9 shrink-0 items-center gap-2 whitespace-nowrap rounded-md bg-accent px-4 text-sm font-semibold text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-60 pointer-coarse:h-11"
            >
              {running ? (
                <Loader2 className="size-4 animate-spin" aria-hidden />
              ) : (
                <Radar className="size-4" aria-hidden />
              )}
              {running ? "Scanning…" : "Scan now"}
            </button>
            <Link
              to="/settings"
              search={{ tab: "discovery" }}
              aria-label="Tune For you"
              title="Tune For you"
              className="flex size-9 items-center justify-center rounded-md border border-border text-text-secondary transition-colors hover:bg-surface-hover hover:text-text pointer-coarse:size-11"
            >
              <SlidersHorizontal className="size-4" aria-hidden />
            </Link>
          </div>
        </header>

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
        ) : null}

        {isLoading ? (
          <div
            className="h-[340px] animate-pulse rounded-xl bg-surface"
            aria-hidden
          />
        ) : !picks.length ? (
          <EmptyFeed
            scanned={Boolean(last)}
            running={running}
            onScan={() => void run()}
          />
        ) : (
          <>
            {top ? (
              <Rise i={1}>
                <TopPick pick={top} isNew={isNew(top)} />
              </Rise>
            ) : null}

            <Rise i={2}>
              <section className="space-y-4" aria-labelledby="picks-title">
                <SectionHeading
                  id="picks-title"
                  title="Your picks"
                  count={shown.length}
                  subtitle="Ranked by how strongly each one matches your taste profile"
                  action={
                    <label className="relative">
                      <span className="sr-only">Sort picks</span>
                      <select
                        value={sort}
                        onChange={(e) => setSort(e.target.value as Sort)}
                        className="h-8 rounded-md border border-border bg-surface px-2.5 text-[13px] text-text pointer-coarse:h-10"
                      >
                        <option value="match">Best match</option>
                        <option value="newest">Newest found</option>
                        <option value="soonest">Airing soonest</option>
                      </select>
                    </label>
                  }
                />
                <div
                  className="flex flex-wrap gap-1.5"
                  role="tablist"
                  aria-label="Filter picks"
                >
                  {(
                    [
                      ["all", "All", picks.length],
                      ["new", "New", newCount],
                      [
                        "airing",
                        "Airing",
                        picks.filter((p) => p.media.status === "RELEASING")
                          .length,
                      ],
                      [
                        "upcoming",
                        "Upcoming",
                        picks.filter(
                          (p) => p.media.status === "NOT_YET_RELEASED",
                        ).length,
                      ],
                    ] as const
                  ).map(([key, label, count]) => (
                    <button
                      key={key}
                      type="button"
                      role="tab"
                      aria-selected={filter === key}
                      onClick={() => setFilter(key)}
                      className={cn(
                        "flex h-8 items-center gap-1.5 rounded-md px-3 text-[13px] font-medium transition-colors pointer-coarse:h-10",
                        filter === key
                          ? "bg-accent/10 text-accent"
                          : "text-text-secondary hover:bg-surface-hover hover:text-text",
                      )}
                    >
                      {label}
                      <span
                        className={cn(
                          "text-xs tabular-nums",
                          filter === key ? "text-accent/80" : "text-text-muted",
                        )}
                      >
                        {count}
                      </span>
                    </button>
                  ))}
                </div>
                {shown.length ? (
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(176px,1fr))] gap-x-4 gap-y-7">
                    {shown.map((p) => (
                      <PickTile
                        key={p.media.id}
                        pick={p}
                        isNew={isNew(p)}
                        match={p.score / maxScore}
                      />
                    ))}
                  </div>
                ) : (
                  <p className="rounded-lg border border-border bg-surface px-4 py-6 text-center text-sm text-text-muted">
                    Nothing here with this filter.
                  </p>
                )}
              </section>
            </Rise>
          </>
        )}

        {explore.length ? (
          <Rise i={3}>
            <section className="space-y-4" aria-labelledby="outside-title">
              <SectionHeading
                id="outside-title"
                title={
                  <span className="inline-flex items-center gap-2">
                    <Shuffle className="size-4 text-info" aria-hidden />
                    Outside your usual
                  </span>
                }
                count={explore.length}
                subtitle="Well-rated shows in genres you rarely watch — a nudge out of the comfort zone"
              />
              <div className="grid grid-cols-[repeat(auto-fill,minmax(176px,1fr))] gap-x-4 gap-y-7">
                {explore.map((p) => (
                  <ExploreTile key={p.media.id} pick={p} />
                ))}
              </div>
            </section>
          </Rise>
        ) : null}

        <Rise i={4}>
          <section className="space-y-4" aria-labelledby="taste-title">
            <SectionHeading
              id="taste-title"
              title={
                <span className="inline-flex items-center gap-2">
                  <Compass className="size-4 text-accent" aria-hidden />
                  Your taste
                </span>
              }
              subtitle="What For you looks for — built from what you've finished and are watching"
            />
            <div className="rounded-xl border border-border bg-surface p-5">
              <TasteProfile tags={data?.profile ?? []} />
              <p className="mt-5 max-w-3xl text-xs leading-relaxed text-text-muted">
                Each tag is weighted by your score, how strongly it fits a show,
                and how far you watched. Shows already on your list are never
                suggested, and anything you hide stays hidden.
                {last
                  ? ` Last scan looked at ${last.candidates.toLocaleString()} airing and upcoming shows.`
                  : ""}
              </p>
            </div>
          </section>
        </Rise>

        {data?.profile.length ? <KeepDigging /> : null}
      </div>
    </div>
  );
}

// ─── Keep digging (endless) ─────────────────────────────────────────────────

function KeepDigging() {
  const {
    picks,
    fetchNextPage,
    hasNextPage,
    isFetching,
    isFetchingNextPage,
    isError,
    isLoading,
    refetch,
  } = useDeepDive();
  const sentinel = useRef<HTMLDivElement>(null);
  const maxScore = Math.max(1, ...picks.map((p) => p.score));
  const gems = picks.filter((p) => p.gem).length;

  // Load the next batch while the bottom is still ~two screens away.
  useEffect(() => {
    const el = sentinel.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (
          entries[0]?.isIntersecting &&
          hasNextPage &&
          !isFetching &&
          !isError
        )
          void fetchNextPage();
      },
      { rootMargin: "1200px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [fetchNextPage, hasNextPage, isFetching, isError]);

  return (
    <section className="space-y-4" aria-labelledby="dig-title">
      <SectionHeading
        id="dig-title"
        title={
          <span className="inline-flex items-center gap-2">
            <Pickaxe className="size-4 text-accent" aria-hidden />
            Keep digging
          </span>
        }
        count={picks.length || undefined}
        subtitle={
          picks.length
            ? `Matches from AniList's whole catalogue, finished shows included${gems ? ` · ${gems} hidden gem${gems === 1 ? "" : "s"}` : ""} — scroll for more`
            : "Matches from AniList's whole catalogue, finished shows included"
        }
      />
      <div
        className="grid grid-cols-[repeat(auto-fill,minmax(176px,1fr))] gap-x-4 gap-y-7"
        aria-busy={isFetching}
      >
        {picks.map((p) => (
          <DeepTile key={p.media.id} pick={p} match={p.score / maxScore} />
        ))}
        {isLoading || isFetchingNextPage
          ? Array.from({ length: 6 }, (_, idx) => `deep-skeleton-${idx}`).map(
              (skeletonKey) => (
                <div key={skeletonKey} className="space-y-2" aria-hidden>
                  <div className="aspect-[2/3] animate-pulse rounded-lg bg-surface" />
                  <div className="h-3 w-4/5 animate-pulse rounded bg-surface" />
                  <div className="h-2.5 w-1/2 animate-pulse rounded bg-surface" />
                </div>
              ),
            )
          : null}
      </div>

      <div
        ref={sentinel}
        className="flex min-h-12 items-center justify-center"
        role="status"
      >
        {isError ? (
          <div className="flex items-center gap-3 text-sm text-text-secondary">
            AniList is busy — couldn't dig further right now.
            <button
              type="button"
              onClick={() => void (picks.length ? fetchNextPage() : refetch())}
              className="toki-btn h-9 pointer-coarse:h-11"
            >
              Try again
            </button>
          </div>
        ) : isFetching ? (
          <span className="inline-flex items-center gap-2 text-sm text-text-muted">
            <Loader2 className="size-4 animate-spin" aria-hidden />
            Digging through the catalogue…
          </span>
        ) : hasNextPage ? (
          <button
            type="button"
            onClick={() => void fetchNextPage()}
            className="toki-btn h-9 pointer-coarse:h-11"
          >
            Load more
          </button>
        ) : picks.length ? (
          <span className="text-sm text-text-muted">
            That's everything that matches your taste — for now. Scan again as
            your list grows.
          </span>
        ) : null}
      </div>
    </section>
  );
}

function DeepTile({ pick, match }: { pick: DeepPick; match: number }) {
  const m = pick.media;
  return (
    <Tile
      media={m}
      why={null}
      chips={pick.matchedTags}
      match={match}
      badge={
        pick.gem ? (
          <span className="inline-flex items-center gap-1 rounded bg-accent px-1.5 py-0.5 text-[10px] font-bold uppercase text-accent-fg">
            <Gem className="size-3" aria-hidden />
            Hidden gem
          </span>
        ) : (
          <span
            className={cn(
              "rounded bg-bg/80 px-1.5 py-0.5 text-[10px] font-semibold uppercase",
              m.status === "RELEASING" ? "text-accent" : "text-text-secondary",
            )}
          >
            {mediaStatusLabel(m.status)}
          </span>
        )
      }
    />
  );
}

function Rise({ i, children }: { i: number; children: ReactNode }) {
  return (
    <div className="toki-rise" style={{ "--i": i } as CSSProperties}>
      {children}
    </div>
  );
}

// ─── Pieces ─────────────────────────────────────────────────────────────────

function meta(m: PickMedia): string {
  return [
    m.season && m.seasonYear
      ? seasonLabel(m.season, m.seasonYear)
      : m.seasonYear,
    m.format?.replace(/_/g, " "),
    m.episodes ? `${m.episodes} eps` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** "Because you watched X", when the taste model found the closest show (otherwise the tag chips say why). */
function useWhy(pick: Pick): string | null {
  const listed = useListedMap();
  const becauseEntry = pick.because
    ? listed.get(pick.because.mediaId)
    : undefined;
  const because = becauseEntry
    ? mediaDisplayTitle(becauseEntry.media)
    : pick.because?.title;
  return because ? `Because you watched ${because}` : null;
}

function useAddToList(media: PickMedia) {
  const save = useSaveListEntry();
  const del = useDeleteListEntry();
  const title = mediaDisplayTitle(media);
  return {
    pending: save.isPending,
    add: async (status: MediaListStatus) => {
      try {
        const created = await save.mutateAsync({ mediaId: media.id, status });
        toast(`Added ${title} to ${statusLabel(status)}.`, {
          action: {
            label: "Undo",
            run: () => void del.mutateAsync(created.id),
          },
        });
      } catch (e) {
        toast(
          e instanceof Error && e.message
            ? `Couldn't update your list: ${e.message}`
            : "Couldn't update your list.",
          {
            tone: "error",
          },
        );
      }
    },
  };
}

function TopPick({ pick, isNew }: { pick: Pick; isNew: boolean }) {
  const m = pick.media;
  const title = mediaDisplayTitle(m);
  const why = useWhy(pick);
  const { add, pending } = useAddToList(m);
  const dismiss = useDismissPick();
  const art = m.coverImage.large;
  const next = m.nextAiringEpisode;
  return (
    <section
      {...animeTarget(m)}
      className="relative isolate overflow-hidden rounded-xl border border-border bg-surface"
      aria-label="Top pick"
    >
      {m.coverImage.color ? (
        <div
          className="absolute inset-0 -z-20 opacity-25"
          style={{ backgroundColor: m.coverImage.color }}
        />
      ) : null}
      {m.bannerImage ? (
        <Img
          src={m.bannerImage}
          className="absolute inset-0 -z-20 h-full w-full object-cover object-[center_30%] opacity-70"
        />
      ) : art ? (
        <Img
          src={art}
          className="absolute inset-0 -z-20 h-full w-full scale-110 object-cover opacity-40 blur-2xl"
        />
      ) : null}
      <div className="absolute inset-0 -z-10 bg-gradient-to-r from-bg via-bg/80 to-bg/20" />
      <div className="absolute inset-0 -z-10 bg-gradient-to-t from-bg/80 to-transparent" />

      <div className="flex gap-6 p-6 @4xl:p-8">
        <Link
          to="/media/$id"
          params={{ id: String(m.id) }}
          tabIndex={-1}
          aria-hidden
          className="hidden shrink-0 self-end overflow-hidden rounded-lg shadow-2xl shadow-black/50 ring-1 ring-white/10 @3xl:block"
        >
          <Cover entry={{ media: m }} className="h-[240px] w-[160px]" />
        </Link>
        <div className="flex min-w-0 flex-1 flex-col justify-end gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1 rounded bg-accent px-2 py-0.5 text-xs font-bold text-accent-fg">
              <Sparkles className="size-3.5" aria-hidden />
              Top pick
            </span>
            {isNew ? (
              <span className="toki-section-title text-accent">New</span>
            ) : null}
            <span className="rounded bg-bg/70 px-2 py-0.5 text-xs font-medium text-text-secondary ring-1 ring-white/10">
              {mediaStatusLabel(m.status)}
              {next?.episode != null && next.timeUntilAiring != null
                ? ` · Ep ${next.episode} in ${formatTimeUntil(next.timeUntilAiring)}`
                : ""}
            </span>
          </div>
          <Link
            to="/media/$id"
            params={{ id: String(m.id) }}
            className="line-clamp-2 max-w-3xl text-[28px] font-bold leading-tight tracking-tight text-text transition-colors hover:text-accent @4xl:text-[36px]"
          >
            {title}
          </Link>
          <p className="text-sm text-text-secondary">
            {[
              m.averageScore ? `★ ${(m.averageScore / 10).toFixed(1)}` : null,
              meta(m),
              m.genres?.slice(0, 3).join(", "),
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
          <p className="text-[15px] font-medium text-text">
            {why ?? "Matches what you love:"}
          </p>
          <div className="flex flex-wrap gap-1.5">
            {pick.matchedTags.slice(0, 6).map((t) => (
              <span
                key={t}
                className="rounded-md bg-bg/60 px-2 py-0.5 text-xs text-text-secondary ring-1 ring-white/10"
              >
                {t}
              </span>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2.5 pt-1">
            <button
              type="button"
              disabled={pending}
              onClick={() => void add("CURRENT")}
              className="inline-flex h-11 items-center gap-2 rounded-md bg-accent px-5 text-sm font-semibold text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-60"
            >
              <Play className="size-4 fill-current" aria-hidden />
              Start watching
            </button>
            <button
              type="button"
              disabled={pending}
              onClick={() => void add("PLANNING")}
              className="inline-flex h-11 items-center gap-2 rounded-md border border-white/15 bg-bg/60 px-5 text-sm font-medium text-text transition-colors hover:bg-surface-hover disabled:opacity-60"
            >
              <Plus className="size-4" aria-hidden />
              Plan to Watch
            </button>
            <button
              type="button"
              onClick={() => void dismiss(m.id, title)}
              className="toki-hit inline-flex items-center gap-1.5 px-1 text-[13px] font-medium text-text-secondary transition-colors hover:text-text pointer-coarse:h-11 pointer-coarse:px-3"
            >
              <X className="size-4" aria-hidden />
              Not interested
            </button>
          </div>
        </div>
      </div>
    </section>
  );
}

/** Poster-led card shared by picks and Outside your usual. */
function Tile({
  media: m,
  badge,
  why,
  chips,
  chipTone = "muted",
  match,
}: {
  media: PickMedia;
  badge?: ReactNode;
  why: string | null;
  chips: string[];
  chipTone?: "muted" | "novel";
  match?: number;
}) {
  const title = mediaDisplayTitle(m);
  const hover = useAnimeHoverCard(m);
  const { add, pending } = useAddToList(m);
  const dismiss = useDismissPick();
  return (
    <article {...animeTarget(m)} className="group flex min-w-0 flex-col">
      <div className="relative">
        <Link
          to="/media/$id"
          params={{ id: String(m.id) }}
          className="relative block aspect-[2/3] overflow-hidden rounded-lg bg-surface-active ring-1 ring-border"
          aria-label={title}
          {...hover.trigger}
        >
          <Cover
            entry={{ media: m }}
            className="h-full w-full transition-transform duration-200 group-hover:scale-[1.02]"
          />
          <div className="absolute left-2 top-2 flex flex-wrap gap-1">
            {badge}
          </div>
          {m.averageScore ? (
            <span className="absolute bottom-2 left-2 rounded bg-bg/80 px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-text">
              ★ {(m.averageScore / 10).toFixed(1)}
            </span>
          ) : null}
        </Link>
        {hover.card}
        <button
          type="button"
          onClick={() => void dismiss(m.id, title)}
          aria-label={`Not interested in ${title}`}
          title="Not interested"
          className="absolute right-1.5 top-1.5 flex size-7 items-center justify-center rounded-full bg-bg/80 text-text-secondary opacity-0 transition-opacity hover:text-text focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:size-9 pointer-coarse:opacity-100"
        >
          <X className="size-3.5" aria-hidden />
        </button>
      </div>

      <div className="mt-2.5 flex min-w-0 flex-1 flex-col gap-1.5">
        <Link
          to="/media/$id"
          params={{ id: String(m.id) }}
          className="toki-hit line-clamp-2 text-[13px] font-semibold leading-snug text-text transition-colors hover:text-accent"
        >
          {title}
        </Link>
        <div className="truncate text-xs text-text-muted">{meta(m)}</div>
        {match != null ? (
          <div
            className="flex items-center gap-2"
            title="How strongly this matches your taste profile"
          >
            <div className="h-1 flex-1 overflow-hidden rounded-full bg-border">
              <div
                className="h-full rounded-full bg-accent"
                style={{ width: `${Math.max(8, Math.round(match * 100))}%` }}
              />
            </div>
            <span className="text-[11px] font-medium tabular-nums text-text-secondary">
              {Math.round(match * 100)}%
            </span>
          </div>
        ) : null}
        {why ? (
          <p className="line-clamp-2 text-xs text-text-secondary">{why}</p>
        ) : null}
        <div className="flex flex-wrap gap-1">
          {chips.slice(0, 3).map((c) => (
            <span
              key={c}
              className={cn(
                "rounded px-1.5 py-0.5 text-[11px]",
                chipTone === "novel"
                  ? "bg-info/15 text-info"
                  : "bg-surface-active text-text-secondary",
              )}
            >
              {c}
            </span>
          ))}
        </div>
        <PlanWatchButtons
          title={title}
          pending={pending}
          onAdd={(st) => void add(st)}
          stretch
          className="mt-auto pt-1"
        />
      </div>
    </article>
  );
}

function PickTile({
  pick,
  isNew,
  match,
}: {
  pick: Pick;
  isNew: boolean;
  match: number;
}) {
  const why = useWhy(pick);
  const m = pick.media;
  return (
    <Tile
      media={m}
      why={why}
      chips={pick.matchedTags}
      match={match}
      badge={
        <>
          {isNew ? (
            <span className="rounded bg-accent px-1.5 py-0.5 text-[10px] font-bold uppercase text-accent-fg">
              New
            </span>
          ) : null}
          <span
            className={cn(
              "rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase",
              m.status === "RELEASING"
                ? "bg-bg/80 text-accent"
                : "bg-bg/80 text-info",
            )}
          >
            {mediaStatusLabel(m.status)}
          </span>
        </>
      }
    />
  );
}

function ExploreTile({ pick }: { pick: ExplorePick }) {
  return (
    <Tile
      media={pick.media}
      why={reasonText(pick.reason)}
      chips={pick.reason.genres}
      chipTone="novel"
    />
  );
}

function EmptyFeed({
  scanned,
  running,
  onScan,
}: {
  scanned: boolean;
  running: boolean;
  onScan: () => void;
}) {
  return (
    <section className="mx-auto max-w-lg py-14 text-center">
      <Sparkles className="mx-auto size-8 text-accent" aria-hidden />
      <h2 className="mt-4 text-[22px] font-semibold tracking-tight text-text">
        {running
          ? "Finding your picks…"
          : scanned
            ? "Nothing new matched this time"
            : "Let's find you something"}
      </h2>
      <p className="mt-2 text-[15px] leading-relaxed text-text-secondary">
        {running
          ? "Reading your list and checking what's airing and coming up."
          : scanned
            ? "Toki checks airing and upcoming shows every day — new matches land here."
            : "Toki builds a taste profile from what you've watched and checks what's airing and coming up for matches."}
      </p>
      {!running && !scanned ? (
        <button
          type="button"
          onClick={onScan}
          className="mt-6 inline-flex h-11 items-center gap-2 rounded-md bg-accent px-5 text-sm font-semibold text-accent-fg transition-opacity hover:opacity-90"
        >
          <Radar className="size-4" aria-hidden />
          Find my picks
        </button>
      ) : null}
    </section>
  );
}
