import { useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { mediaDisplayTitle } from "@/lib/anilist/api";
import { useEntriesByStatus, useSaveListEntry } from "@/lib/anilist/hooks";
import type { MediaListEntry, MediaListStatus } from "@/lib/anilist/types";
import { useAuth } from "@/lib/auth-context";
import { formatAiringAt, formatTimeUntil } from "@/lib/time";
import { cn, statusLabel } from "@/lib/utils";

function EntryCard({
  entry,
  onBump,
  busy,
  compact,
}: {
  entry: MediaListEntry;
  onBump: (entry: MediaListEntry) => void;
  busy: boolean;
  compact?: boolean;
}) {
  const title = mediaDisplayTitle(entry.media);
  const cover = entry.media.coverImage.large ?? entry.media.coverImage.medium;
  const total = entry.media.episodes;
  const progressRatio =
    total != null && total > 0 ? Math.min(1, Math.max(0, entry.progress / total)) : null;
  const canBump =
    entry.status === "CURRENT" || entry.status === "REPEATING" || entry.status === "PAUSED";
  const score =
    entry.score > 0
      ? entry.score
      : entry.media.averageScore != null
        ? entry.media.averageScore / 10
        : null;

  return (
    <article
      className={cn(
        "group flex flex-col overflow-hidden rounded-lg border border-border bg-surface transition-colors hover:bg-surface-hover",
        compact && "min-w-[9.5rem] max-w-[11rem] shrink-0",
      )}
    >
      <Link
        to="/media/$id"
        params={{ id: String(entry.media.id) }}
        className="relative block aspect-[2/3] overflow-hidden bg-surface-active"
      >
        {cover ? (
          <img
            src={cover}
            alt=""
            className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.02]"
          />
        ) : null}
        {entry.status === "CURRENT" || entry.status === "REPEATING" ? (
          <span className="absolute left-1.5 top-1.5 rounded bg-bg/85 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-text backdrop-blur-sm">
            EP {entry.progress}
            {total != null ? `/${total}` : ""}
          </span>
        ) : null}
        {score != null && score > 0 ? (
          <span className="absolute right-1.5 top-1.5 rounded bg-bg/85 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-text backdrop-blur-sm">
            <span className="text-accent">★</span> {score % 1 === 0 ? score : score.toFixed(1)}
          </span>
        ) : null}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-bg/95 via-bg/45 to-transparent px-2 pb-2 pt-8">
          <div className="line-clamp-2 text-[12px] font-semibold leading-snug text-text">{title}</div>
        </div>
        {progressRatio != null ? (
          <div
            className="absolute inset-x-0 bottom-0 h-0.5 bg-surface-active/80"
            role="progressbar"
            aria-valuenow={entry.progress}
            aria-valuemin={0}
            aria-valuemax={total ?? undefined}
            aria-label={`Episode progress ${entry.progress} of ${total}`}
          >
            <div className="h-full bg-accent" style={{ width: `${progressRatio * 100}%` }} />
          </div>
        ) : null}
      </Link>

      {!compact ? (
        <div className="flex flex-1 flex-col gap-1.5 p-2">
          <div className="flex items-center justify-between gap-2 text-[11px] text-text-muted">
            <span>{statusLabel(entry.status)}</span>
            {entry.media.format ? <span className="truncate">{entry.media.format}</span> : null}
          </div>
          {canBump ? (
            <div className="mt-auto flex items-center justify-between gap-2">
              <span className="text-xs font-medium tabular-nums text-text-secondary">
                {entry.progress}
                {total != null ? <span className="font-normal text-text-muted"> / {total}</span> : null}
              </span>
              <button
                type="button"
                disabled={busy}
                onClick={() => onBump(entry)}
                className="rounded-md bg-accent px-2 py-0.5 text-[11px] font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
              >
                +1
              </button>
            </div>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

function HomeHero({ entry }: { entry: MediaListEntry | null }) {
  if (!entry) {
    return (
      <section className="relative overflow-hidden rounded-lg border border-border bg-surface">
        <div className="flex min-h-[200px] flex-col justify-end gap-3 p-6 sm:min-h-[240px]">
          <p className="text-xs font-medium uppercase tracking-wide text-text-muted">Home</p>
          <h1 className="max-w-xl text-2xl font-semibold tracking-tight sm:text-3xl">
            Nothing on deck
          </h1>
          <p className="max-w-md text-sm text-text-secondary">
            Add something from Search or move a title to Watching to get a hero and Continue row.
          </p>
          <Link to="/search" className="toki-btn-primary inline-flex w-fit">
            Search anime
          </Link>
        </div>
      </section>
    );
  }

  const title = mediaDisplayTitle(entry.media);
  const banner = entry.media.bannerImage;
  const cover = entry.media.coverImage.large ?? entry.media.coverImage.medium;
  const total = entry.media.episodes;
  const next = entry.media.nextAiringEpisode;
  const blurb = entry.media.genres?.slice(0, 3).join(" · ");

  return (
    <section className="relative overflow-hidden rounded-lg border border-border bg-surface">
      <div className="absolute inset-0">
        {banner || cover ? (
          <img
            src={banner ?? cover ?? undefined}
            alt=""
            className={cn(
              "h-full w-full object-cover",
              !banner && cover && "object-[center_20%] scale-105 opacity-50 blur-[2px]",
            )}
          />
        ) : (
          <div className="h-full w-full bg-surface-active" />
        )}
        <div className="absolute inset-0 bg-gradient-to-r from-bg via-bg/85 to-bg/20" />
        <div className="absolute inset-0 bg-gradient-to-t from-bg via-transparent to-bg/40" />
      </div>

      <div className="relative flex min-h-[220px] flex-col justify-end gap-3 p-5 sm:min-h-[280px] sm:p-7">
        <div className="flex flex-wrap items-center gap-2 text-[11px] font-medium uppercase tracking-wide text-text-secondary">
          <span className="rounded bg-accent/15 px-1.5 py-0.5 text-accent">Watching</span>
          {entry.media.format ? (
            <span className="rounded bg-bg/50 px-1.5 py-0.5 backdrop-blur-sm">{entry.media.format}</span>
          ) : null}
          {entry.media.season && entry.media.seasonYear ? (
            <span className="rounded bg-bg/50 px-1.5 py-0.5 backdrop-blur-sm">
              {entry.media.season} {entry.media.seasonYear}
            </span>
          ) : null}
          {entry.media.averageScore != null ? (
            <span className="rounded bg-bg/50 px-1.5 py-0.5 tabular-nums backdrop-blur-sm">
              ★ {(entry.media.averageScore / 10).toFixed(1)}
            </span>
          ) : null}
        </div>

        <h1 className="max-w-2xl text-2xl font-semibold tracking-tight text-text sm:text-3xl lg:text-4xl">
          {title}
        </h1>

        {blurb ? <p className="max-w-xl text-sm text-text-secondary">{blurb}</p> : null}

        <p className="text-sm tabular-nums text-text-secondary">
          Progress{" "}
          <span className="font-semibold text-text">
            {entry.progress}
            {total != null ? ` / ${total}` : ""}
          </span>
          {next?.episode != null ? (
            <span className="text-text-muted">
              {" "}
              · next ep {next.episode}
              {next.timeUntilAiring != null ? ` in ${formatTimeUntil(next.timeUntilAiring)}` : ""}
            </span>
          ) : null}
        </p>

        <div className="flex flex-wrap gap-2 pt-1">
          <Link
            to="/media/$id"
            params={{ id: String(entry.media.id) }}
            className="toki-btn-primary inline-flex"
          >
            Open show
          </Link>
          <Link
            to="/media/$id"
            params={{ id: String(entry.media.id) }}
            className="toki-btn inline-flex"
          >
            Details
          </Link>
        </div>
      </div>
    </section>
  );
}

function RightRail({
  watching,
  planning,
  completed,
  airingSoon,
  counts,
  onRefresh,
  refreshing,
}: {
  watching: MediaListEntry[];
  planning: MediaListEntry[];
  completed: number;
  airingSoon: MediaListEntry[];
  counts: Record<string, number>;
  onRefresh: () => void;
  refreshing: boolean;
}) {
  return (
    <aside className="hidden w-72 shrink-0 flex-col gap-4 xl:flex">
      <section className="rounded-lg border border-border bg-surface p-3">
        <div className="mb-2 flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wide text-text-muted">Your list</h2>
          <button
            type="button"
            onClick={onRefresh}
            disabled={refreshing}
            className="text-[11px] font-medium text-text-secondary hover:text-accent disabled:opacity-50"
          >
            {refreshing ? "…" : "Refresh"}
          </button>
        </div>
        <ol className="space-y-1.5">
          {(
            [
              ["CURRENT", "Watching"],
              ["PLANNING", "Plan"],
              ["COMPLETED", "Done"],
              ["PAUSED", "Paused"],
              ["DROPPED", "Dropped"],
              ["REPEATING", "Rewatch"],
            ] as const
          ).map(([key, label], i) => (
            <li
              key={key}
              className="flex items-center gap-2 rounded-md px-1.5 py-1 text-sm hover:bg-surface-hover"
            >
              <span className="w-5 tabular-nums text-xs font-semibold text-text-muted">{i + 1}</span>
              <span className="flex-1 text-text-secondary">{label}</span>
              <span className="tabular-nums font-medium text-text">{counts[key] ?? 0}</span>
            </li>
          ))}
        </ol>
        <p className="mt-3 border-t border-border pt-2 text-[11px] text-text-muted">
          {completed} completed · {watching.length} active · {planning.length} planned
        </p>
      </section>

      <section className="rounded-lg border border-border bg-surface p-3">
        <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-text-muted">
          Airing soon
        </h2>
        {airingSoon.length === 0 ? (
          <p className="text-xs text-text-muted">No upcoming episodes on Watching.</p>
        ) : (
          <ul className="space-y-2">
            {airingSoon.slice(0, 8).map((e) => {
              const next = e.media.nextAiringEpisode;
              return (
                <li key={e.id}>
                  <Link
                    to="/media/$id"
                    params={{ id: String(e.media.id) }}
                    className="flex gap-2 rounded-md p-1 transition-colors hover:bg-surface-hover"
                  >
                    <img
                      src={e.media.coverImage.medium ?? e.media.coverImage.large ?? undefined}
                      alt=""
                      className="size-10 shrink-0 rounded object-cover bg-surface-active"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="line-clamp-1 text-xs font-medium text-text">
                        {mediaDisplayTitle(e.media)}
                      </div>
                      <div className="mt-0.5 text-[11px] tabular-nums text-text-muted">
                        Ep {next?.episode ?? "?"}
                        {next?.timeUntilAiring != null
                          ? ` · ${formatTimeUntil(next.timeUntilAiring)}`
                          : ""}
                      </div>
                      {next?.airingAt != null ? (
                        <div className="text-[10px] text-text-muted">{formatAiringAt(next.airingAt)}</div>
                      ) : null}
                    </div>
                  </Link>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="rounded-lg border border-border bg-surface p-3">
        <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-text-muted">Continue</h2>
        {watching.length === 0 ? (
          <p className="text-xs text-text-muted">Empty watching list.</p>
        ) : (
          <ol className="space-y-2">
            {watching.slice(0, 6).map((e, i) => (
              <li key={e.id}>
                <Link
                  to="/media/$id"
                  params={{ id: String(e.media.id) }}
                  className="flex items-center gap-2 rounded-md p-1 hover:bg-surface-hover"
                >
                  <span className="w-4 text-xs font-semibold tabular-nums text-accent">{i + 1}</span>
                  <span className="min-w-0 flex-1 truncate text-xs text-text-secondary">
                    {mediaDisplayTitle(e.media)}
                  </span>
                  <span className="shrink-0 text-[11px] tabular-nums text-text-muted">
                    {e.progress}
                    {e.media.episodes != null ? `/${e.media.episodes}` : ""}
                  </span>
                </Link>
              </li>
            ))}
          </ol>
        )}
      </section>
    </aside>
  );
}

function emptyFilterCopy(filter: MediaListStatus | "ALL"): { title: string; body: string } {
  if (filter === "ALL") {
    return {
      title: "No anime on your list yet",
      body: "Search for a title and add it to start tracking.",
    };
  }
  if (filter === "CURRENT") {
    return {
      title: "Nothing watching right now",
      body: "Add something from Plan to Watch, or search for a new series.",
    };
  }
  return {
    title: `No ${statusLabel(filter).toLowerCase()} titles`,
    body: "Try another status tab, or search to add anime.",
  };
}

export function LibraryPage() {
  const { viewer } = useAuth();
  const {
    byStatus,
    statusOrder,
    isLoading,
    isError,
    error,
    refetch,
    isFetching,
    fromCache,
    isPlaceholderData,
    data,
  } = useEntriesByStatus();
  const save = useSaveListEntry();
  const [filter, setFilter] = useState<MediaListStatus | "ALL">("ALL");

  const watching = byStatus.get("CURRENT") ?? [];
  const planning = byStatus.get("PLANNING") ?? [];
  const repeating = byStatus.get("REPEATING") ?? [];
  const continueRows = useMemo(() => {
    return [...watching, ...repeating].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  }, [watching, repeating]);

  const hero = continueRows[0] ?? null;

  const airingSoon = useMemo(() => {
    return continueRows
      .filter((e) => e.media.nextAiringEpisode?.airingAt != null)
      .sort(
        (a, b) =>
          (a.media.nextAiringEpisode?.airingAt ?? Infinity) -
          (b.media.nextAiringEpisode?.airingAt ?? Infinity),
      );
  }, [continueRows]);

  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const s of statusOrder) c[s] = byStatus.get(s)?.length ?? 0;
    return c;
  }, [statusOrder, byStatus]);

  const visibleStatuses = useMemo(() => {
    if (filter === "ALL") {
      return statusOrder.filter((s) => s !== "CURRENT" && s !== "REPEATING");
    }
    return [filter];
  }, [filter, statusOrder]);

  const visibleCount = useMemo(() => {
    if (filter === "CURRENT" || filter === "REPEATING") {
      return byStatus.get(filter)?.length ?? 0;
    }
    return visibleStatuses.reduce((sum, status) => sum + (byStatus.get(status)?.length ?? 0), 0);
  }, [visibleStatuses, byStatus, filter]);

  const hasAnyLists = useMemo(() => {
    return statusOrder.some((status) => (byStatus.get(status)?.length ?? 0) > 0);
  }, [statusOrder, byStatus]);

  const showCachedBanner = Boolean(data) && (fromCache || isPlaceholderData) && !isLoading;

  async function bump(entry: MediaListEntry) {
    const next = entry.progress + 1;
    const total = entry.media.episodes;
    const completed = total != null && next >= total;
    await save.mutateAsync({
      id: entry.id,
      mediaId: entry.mediaId,
      progress: total != null ? Math.min(next, total) : next,
      status: completed ? "COMPLETED" : entry.status,
    });
  }

  const empty = emptyFilterCopy(filter);
  const tabs = [
    "ALL",
    "CURRENT",
    "PLANNING",
    "COMPLETED",
    "PAUSED",
    "DROPPED",
    "REPEATING",
  ] as const;

  const showHub = filter === "ALL";

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-[1600px] gap-5 px-4 py-4 sm:px-5 lg:px-6">
        <div className="min-w-0 flex-1 space-y-5">
          {showCachedBanner ? (
            <p
              className="rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-sm text-warning"
              role="status"
            >
              Showing cached list (couldn&apos;t refresh)
            </p>
          ) : null}

          {isLoading && !data ? <p className="text-sm text-text-muted">Loading lists…</p> : null}

          {isError && !data ? (
            <p
              className="rounded-md border border-error/40 bg-error/10 px-3 py-2 text-sm text-error"
              role="alert"
            >
              {(error as Error)?.message ?? "Failed to load lists"}
            </p>
          ) : null}

          {showHub && (!isLoading || data) ? <HomeHero entry={hero} /> : null}

          {!showHub ? (
            <header className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <h1 className="text-2xl font-semibold tracking-tight">{statusLabel(filter)}</h1>
                <p className="mt-0.5 text-sm text-text-secondary">
                  {viewer ? (
                    <>
                      <span className="text-text">{viewer.name}</span>
                      <span className="text-text-muted"> · AniList</span>
                    </>
                  ) : (
                    "Your AniList"
                  )}
                </p>
              </div>
            </header>
          ) : null}

          <div
            className="flex gap-1 overflow-x-auto border-b border-border pb-px"
            role="tablist"
            aria-label="List status"
          >
            {tabs.map((key) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={filter === key}
                onClick={() => setFilter(key)}
                className={cn(
                  "shrink-0 border-b-2 px-3 py-2 text-xs font-medium transition-colors",
                  filter === key
                    ? "border-accent text-accent"
                    : "border-transparent text-text-secondary hover:text-text",
                )}
              >
                {key === "ALL" ? "Home" : statusLabel(key)}
                {key !== "ALL" ? (
                  <span className="ml-1.5 tabular-nums text-text-muted">
                    {byStatus.get(key)?.length ?? 0}
                  </span>
                ) : null}
              </button>
            ))}
          </div>

          {!isLoading || data ? (
            <>
              {showHub && continueRows.length > 0 ? (
                <section className="space-y-3">
                  <div className="flex items-end justify-between gap-3">
                    <h2 className="toki-section-title">Continue watching</h2>
                    <button
                      type="button"
                      className="text-xs font-medium text-text-secondary hover:text-accent"
                      onClick={() => setFilter("CURRENT")}
                    >
                      View all
                    </button>
                  </div>
                  <div className="flex gap-3 overflow-x-auto pb-1 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                    {continueRows.map((entry) => (
                      <EntryCard
                        key={entry.id}
                        entry={entry}
                        compact
                        busy={save.isPending}
                        onBump={(e) => void bump(e)}
                      />
                    ))}
                  </div>
                </section>
              ) : null}

              {showHub && planning.length > 0 ? (
                <section className="space-y-3">
                  <div className="flex items-end justify-between gap-3">
                    <h2 className="toki-section-title">
                      Plan to watch
                      <span className="ml-2 tabular-nums font-normal text-text-muted">
                        {planning.length}
                      </span>
                    </h2>
                    <button
                      type="button"
                      className="text-xs font-medium text-text-secondary hover:text-accent"
                      onClick={() => setFilter("PLANNING")}
                    >
                      View all
                    </button>
                  </div>
                  <div className="grid grid-cols-3 gap-2.5 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7">
                    {planning.slice(0, 14).map((entry) => (
                      <EntryCard
                        key={entry.id}
                        entry={entry}
                        busy={save.isPending}
                        onBump={(e) => void bump(e)}
                      />
                    ))}
                  </div>
                </section>
              ) : null}

              {(!showHub && visibleCount === 0) || (showHub && !hasAnyLists) ? (
                <div className="rounded-lg border border-border bg-surface px-6 py-16 text-center">
                  <p className="text-sm font-medium text-text">{empty.title}</p>
                  <p className="mt-1.5 text-sm text-text-muted">{empty.body}</p>
                  {!hasAnyLists ? (
                    <Link to="/search" className="toki-btn-primary mt-4 inline-flex">
                      Search anime
                    </Link>
                  ) : filter !== "ALL" ? (
                    <button type="button" onClick={() => setFilter("ALL")} className="toki-btn mt-4">
                      Back to home
                    </button>
                  ) : null}
                </div>
              ) : !showHub ? (
                <div className="space-y-8">
                  {visibleStatuses.map((status) => {
                    const entries = byStatus.get(status) ?? [];
                    if (!entries.length) return null;
                    return (
                      <section key={status} className="space-y-3">
                        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
                          {entries.map((entry) => (
                            <EntryCard
                              key={entry.id}
                              entry={entry}
                              busy={save.isPending}
                              onBump={(e) => void bump(e)}
                            />
                          ))}
                        </div>
                      </section>
                    );
                  })}
                </div>
              ) : (
                <div className="space-y-8">
                  {visibleStatuses.map((status) => {
                    const entries = byStatus.get(status) ?? [];
                    if (!entries.length || status === "PLANNING") return null;
                    const cap = status === "COMPLETED" ? 14 : 21;
                    return (
                      <section key={status} className="space-y-3">
                        <h2 className="toki-section-title">
                          {statusLabel(status)}
                          <span className="ml-2 tabular-nums font-normal text-text-muted">
                            {entries.length}
                          </span>
                        </h2>
                        <div className="grid grid-cols-3 gap-2.5 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 xl:grid-cols-7">
                          {entries.slice(0, cap).map((entry) => (
                            <EntryCard
                              key={entry.id}
                              entry={entry}
                              busy={save.isPending}
                              onBump={(e) => void bump(e)}
                            />
                          ))}
                        </div>
                        {entries.length > cap ? (
                          <button
                            type="button"
                            className="text-xs font-medium text-text-secondary hover:text-accent"
                            onClick={() => setFilter(status)}
                          >
                            Show all {entries.length}
                          </button>
                        ) : null}
                      </section>
                    );
                  })}
                </div>
              )}
            </>
          ) : null}
        </div>

        <RightRail
          watching={continueRows}
          planning={planning}
          completed={counts.COMPLETED ?? 0}
          airingSoon={airingSoon}
          counts={counts}
          onRefresh={() => void refetch()}
          refreshing={isFetching}
        />
      </div>
    </div>
  );
}
