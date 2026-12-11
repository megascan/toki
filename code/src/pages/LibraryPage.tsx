import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { animeTarget } from "@/components/AnimeMenu";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import {
  ArrowRight,
  ChevronDown,
  ChevronUp,
  LayoutGrid,
  List,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { useAnimeHoverCard } from "@/components/AnimeHoverCard";
import {
  Cover,
  NewBadge,
  PosterCard,
  PosterSkeletonGrid,
  ProgressBar,
  StatusLabel,
} from "@/components/anime";
import { MarkWatchedButton, canMarkNext } from "@/components/MarkWatched";
import { OfflineNotice } from "@/components/OfflineNotice";
import { SectionHeading, Shelf } from "@/components/Shelf";
import { mediaDisplayTitle } from "@/lib/anilist/api";
import { seasonLabel } from "@/lib/anilist/browse";
import {
  formatScore,
  formatWatchTime,
  isInProgress,
  listStats,
  newEpisodes,
  progressRatio,
  userScore10,
} from "@/lib/anilist/derive";
import { useAllEntries } from "@/lib/anilist/hooks";
import { useAuth } from "@/lib/auth-context";
import type { MediaListEntry, MediaListStatus } from "@/lib/anilist/types";
import { formatTimeAgo, formatTimeUntil } from "@/lib/time";
import { cn, statusLabel } from "@/lib/utils";

/** Tab order — active statuses first. */
export const LIBRARY_STATUSES: MediaListStatus[] = [
  "CURRENT",
  "REPEATING",
  "PLANNING",
  "COMPLETED",
  "PAUSED",
  "DROPPED",
];

export type LibrarySearch = { status?: MediaListStatus };

export function parseLibrarySearch(search: Record<string, unknown>): LibrarySearch {
  const s = search.status;
  return typeof s === "string" && (LIBRARY_STATUSES as string[]).includes(s)
    ? { status: s as MediaListStatus }
    : {};
}

// ─── Sorting + filtering ────────────────────────────────────────────────────

type SortKey = "updated" | "title" | "score" | "progress" | "rating" | "year" | "airing";

const SORTS: { key: SortKey; label: string }[] = [
  { key: "updated", label: "Recently updated" },
  { key: "title", label: "Title A–Z" },
  { key: "score", label: "Your score" },
  { key: "rating", label: "AniList score" },
  { key: "progress", label: "Progress" },
  { key: "year", label: "Newest first" },
  { key: "airing", label: "Airing soonest" },
];

/** Nulls always sort last, whatever the direction. */
const desc = (a: number | null | undefined, b: number | null | undefined) => (b ?? -Infinity) - (a ?? -Infinity);
const asc = (a: number | null | undefined, b: number | null | undefined) => (a ?? Infinity) - (b ?? Infinity);

function sortEntries(entries: MediaListEntry[], key: SortKey): MediaListEntry[] {
  const out = [...entries];
  switch (key) {
    case "title":
      return out.sort((a, b) => mediaDisplayTitle(a.media).localeCompare(mediaDisplayTitle(b.media)));
    case "score":
      return out.sort((a, b) => desc(userScore10(a), userScore10(b)));
    case "rating":
      return out.sort((a, b) => desc(a.media.averageScore, b.media.averageScore));
    case "progress":
      return out.sort((a, b) => desc(progressRatio(a), progressRatio(b)));
    case "year":
      return out.sort((a, b) => desc(a.media.seasonYear, b.media.seasonYear));
    case "airing":
      return out.sort((a, b) => asc(a.media.nextAiringEpisode?.airingAt, b.media.nextAiringEpisode?.airingAt));
    default:
      return out.sort((a, b) => desc(a.updatedAt, b.updatedAt));
  }
}

function matches(entry: MediaListEntry, q: string): boolean {
  if (!q) return true;
  const t = entry.media.title;
  return [t.userPreferred, t.english, t.romaji, t.native, ...(entry.media.synonyms ?? [])].some((s) =>
    s?.toLowerCase().includes(q),
  );
}

type GridGroup = { key: string; title: string; subtitle?: string; entries: MediaListEntry[] };

/** Watching, split by what you can do next. */
function watchingGroups(entries: MediaListEntry[]): GridGroup[] {
  const groups = [
    { key: "behind", title: "New episodes", entries: [] as MediaListEntry[] },
    { key: "caught-up", title: "Caught up", entries: [] as MediaListEntry[] },
    { key: "not-started", title: "Not started", entries: [] as MediaListEntry[] },
  ];
  for (const e of entries) {
    if (e.progress === 0) groups[2].entries.push(e);
    else if (newEpisodes(e) > 0) groups[0].entries.push(e);
    else groups[1].entries.push(e);
  }
  const waiting = groups[0].entries.reduce((n, e) => n + newEpisodes(e), 0);
  const subtitles: Record<string, string> = {
    behind: `${waiting} episode${waiting === 1 ? "" : "s"} aired and waiting for you`,
    "caught-up": "You're up to date — waiting on the next episode",
    "not-started": "On your list, episode 1 still ahead",
  };
  return groups.filter((g) => g.entries.length).map((g) => ({ ...g, subtitle: subtitles[g.key] }));
}

// ─── Persisted view preferences (device-level) ──────────────────────────────

type View = "grid" | "list";

function useStored<T extends string>(key: string, fallback: T, allowed: readonly T[]) {
  const [value, setValue] = useState<T>(() => {
    const v = localStorage.getItem(key) as T | null;
    return v && allowed.includes(v) ? v : fallback;
  });
  useEffect(() => localStorage.setItem(key, value), [key, value]);
  return [value, setValue] as const;
}

// ─── Page ───────────────────────────────────────────────────────────────────

const PAGE = "mx-auto w-full max-w-[1440px] px-6 @5xl:px-8";

/**
 * Your collection (design.md §1: a personal collection, not a database).
 * "All" is an overview — one shelf per status; each status tab is the full
 * set, with Watching split into new episodes / caught up / not started. Grid
 * for browsing by artwork, List for scanning a lot at once.
 */
export function LibraryPage() {
  const { status } = useSearch({ from: "/authed/library" });
  const navigate = useNavigate({ from: "/library" });
  const { all, byStatus, isLoading, data, isFetching, refetch, fromCache, cachedAt, dataUpdatedAt, isError, error } =
    useAllEntries();
  const [filter, setFilter] = useState("");
  const deferredFilter = useDeferredValue(filter);
  const [sort, setSort] = useStored<SortKey>("toki:library:sort", "updated", SORTS.map((s) => s.key));
  const [view, setView] = useStored<View>("toki:library:view", "grid", ["grid", "list"]);
  const q = deferredFilter.trim().toLowerCase();

  const counts = new Map<MediaListStatus, number>(LIBRARY_STATUSES.map((s) => [s, byStatus.get(s)?.length ?? 0]));
  const stats = useMemo(() => listStats(all), [all]);

  /** Visible entries per status (filtered + sorted). */
  const sections = useMemo(() => {
    const statuses = status ? [status] : LIBRARY_STATUSES;
    return statuses
      .map((s) => ({ status: s, entries: sortEntries(all.filter((e) => e.status === s && matches(e, q)), sort) }))
      .filter((sec) => sec.entries.length > 0);
  }, [all, status, q, sort]);
  const shown = sections.reduce((n, s) => n + s.entries.length, 0);

  /** Grid sections: one per status, except a Watching/Rewatching tab splits by what's next. */
  const gridGroups = useMemo(
    () =>
      sections.flatMap<GridGroup>((sec) =>
        status && (sec.status === "CURRENT" || sec.status === "REPEATING")
          ? watchingGroups(sec.entries)
          : [{ key: sec.status, title: statusLabel(sec.status), entries: sec.entries }],
      ),
    [sections, status],
  );

  const setStatus = useCallback(
    (next?: MediaListStatus) => void navigate({ search: next ? { status: next } : {} }),
    [navigate],
  );
  const loading = isLoading && !data;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className={cn(PAGE, "space-y-4 pt-6")}>
        <LibraryHeader
          total={all.length}
          stats={stats}
          loading={loading}
          syncedAt={fromCache ? null : dataUpdatedAt}
          syncing={isFetching}
          onSync={() => void refetch()}
        />
        {fromCache && data ? (
          <OfflineNotice cachedAt={cachedAt} retrying={isFetching} onRetry={refetch} />
        ) : null}
        {isError && !data ? (
          <p className="rounded-md border border-error/40 bg-error/10 px-3 py-2 text-sm text-error" role="alert">
            {(error as Error)?.message ?? "Couldn't load your list."}
          </p>
        ) : null}
      </div>

      <Toolbar
        status={status}
        counts={counts}
        total={all.length}
        onStatus={setStatus}
        filter={filter}
        onFilter={setFilter}
        sort={sort}
        onSort={setSort}
        view={view}
        onView={setView}
      />

      <div className={cn(PAGE, "pb-12 pt-6")}>
        {loading ? (
          <PosterSkeletonGrid count={18} />
        ) : shown === 0 ? (
          <EmptyLibrary query={deferredFilter.trim()} status={status} libraryEmpty={!all.length} onClear={() => setFilter("")} />
        ) : view === "list" ? (
          <div className="space-y-8">
            {sections.map((sec, i) => (
              <Rise key={sec.status} i={i}>
                <section className="space-y-3" aria-label={statusLabel(sec.status)}>
                  {!status ? <SectionHeading title={statusLabel(sec.status)} count={sec.entries.length} /> : null}
                  <ListView
                    entries={sec.entries}
                    hideStatus={Boolean(status)}
                    sort={sort}
                    onSort={setSort}
                  />
                </section>
              </Rise>
            ))}
          </div>
        ) : !status && !q ? (
          <Overview sections={sections} onSeeAll={setStatus} />
        ) : (
          <div className="space-y-10">
            {gridGroups.map((g, i) => (
              <Rise key={g.key} i={i}>
                <section className="space-y-4" aria-label={g.title}>
                  {gridGroups.length > 1 || !status ? (
                    <SectionHeading title={g.title} count={g.entries.length} subtitle={g.subtitle} />
                  ) : null}
                  <PosterGrid entries={g.entries} hideStatus={Boolean(status)} />
                </section>
              </Rise>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function Rise({ i, children }: { i: number; children: ReactNode }) {
  return (
    <div className="toki-rise" style={{ "--i": Math.min(i, 6) } as CSSProperties}>
      {children}
    </div>
  );
}

// ─── Header ─────────────────────────────────────────────────────────────────

function LibraryHeader({
  total,
  stats,
  loading,
  syncedAt,
  syncing,
  onSync,
}: {
  total: number;
  stats: ReturnType<typeof listStats>;
  loading: boolean;
  /** Epoch ms of the last live sync; null while showing the offline copy. */
  syncedAt: number | null;
  syncing: boolean;
  onSync: () => void;
}) {
  const { isLocal } = useAuth();
  const time = formatWatchTime(stats.minutes);
  const facts = [
    `${total.toLocaleString()} anime`,
    `${stats.episodes.toLocaleString()} episodes`,
    `${time.value} ${time.unit} watched`,
  ];
  return (
    <header className="toki-rise flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
      <div className="min-w-0">
        <h1 className="text-[28px] font-semibold leading-tight tracking-tight text-text">Library</h1>
        <p className="mt-1 text-sm text-text-secondary">
          {loading
            ? "Loading your list…"
            : total
              ? facts.join(" · ")
              : isLocal
                ? "Everything you track lives here, on this computer."
                : "Everything you track on AniList lives here."}
        </p>
      </div>
      {/* A local list has nothing to sync with. */}
      {isLocal ? null : (
        <div className="flex items-center gap-2">
          {syncedAt ? (
            <span className="text-xs text-text-muted" role="status">
              {syncing ? "Syncing with AniList…" : `Synced ${formatTimeAgo(syncedAt / 1000)}`}
            </span>
          ) : null}
          <button
            type="button"
            onClick={onSync}
            disabled={syncing}
            aria-label="Sync with AniList"
            title="Sync with AniList"
            className="flex size-8 pointer-coarse:size-11 items-center justify-center rounded-md border border-border text-text-secondary transition-colors hover:bg-surface-hover hover:text-text disabled:opacity-60"
          >
            <RefreshCw className={cn("size-3.5", syncing && "animate-spin")} aria-hidden />
          </button>
        </div>
      )}
    </header>
  );
}

// ─── Toolbar (sticky) ───────────────────────────────────────────────────────

function Toolbar({
  status,
  counts,
  total,
  onStatus,
  filter,
  onFilter,
  sort,
  onSort,
  view,
  onView,
}: {
  status?: MediaListStatus;
  counts: Map<MediaListStatus, number>;
  total: number;
  onStatus: (s?: MediaListStatus) => void;
  filter: string;
  onFilter: (v: string) => void;
  sort: SortKey;
  onSort: (s: SortKey) => void;
  view: View;
  onView: (v: View) => void;
}) {
  return (
    <div className="sticky top-0 z-20 mt-4 border-b border-border bg-bg">
      <div className={cn(PAGE, "flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2.5")}>
        <div className="-mx-1 flex min-w-0 gap-1 overflow-x-auto px-1" role="tablist" aria-label="List status">
          <StatusTab active={!status} onClick={() => onStatus()} label="All" count={total} />
          {LIBRARY_STATUSES.map((s) => (
            <StatusTab
              key={s}
              active={status === s}
              onClick={() => onStatus(s)}
              label={statusLabel(s)}
              count={counts.get(s) ?? 0}
              hideWhenEmpty={s === "REPEATING"}
            />
          ))}
        </div>

        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:flex-nowrap">
          <label className="relative min-w-0 basis-full sm:basis-auto">
            <span className="sr-only">Filter your library</span>
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-text-muted" aria-hidden />
            <input
              value={filter}
              onChange={(e) => onFilter(e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && onFilter("")}
              placeholder="Filter your library"
              className="h-8 w-full rounded-md border border-border bg-surface pl-8 pr-7 text-[13px] text-text placeholder:text-text-muted pointer-coarse:h-11 sm:w-52"
            />
            {filter ? (
              <button
                type="button"
                onClick={() => onFilter("")}
                className="absolute right-1 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded text-text-muted hover:text-text"
                aria-label="Clear filter"
              >
                <X className="size-3.5" aria-hidden />
              </button>
            ) : null}
          </label>

          <label className="relative min-w-0 flex-1 sm:flex-none">
            <span className="sr-only">Sort by</span>
            <select
              value={sort}
              onChange={(e) => onSort(e.target.value as SortKey)}
              className="h-8 w-full appearance-none rounded-md border border-border bg-surface pl-2.5 pr-7 text-[13px] text-text pointer-coarse:h-11"
            >
              {SORTS.map((s) => (
                <option key={s.key} value={s.key}>
                  {s.label}
                </option>
              ))}
            </select>
            <ChevronDown className="pointer-events-none absolute right-2 top-1/2 size-3.5 -translate-y-1/2 text-text-muted" aria-hidden />
          </label>

          <div className="flex rounded-md border border-border bg-surface p-0.5" role="radiogroup" aria-label="View">
            {(
              [
                ["grid", LayoutGrid, "Grid"],
                ["list", List, "List"],
              ] as const
            ).map(([v, Icon, label]) => (
              <button
                key={v}
                type="button"
                role="radio"
                aria-checked={view === v}
                aria-label={label}
                title={label}
                onClick={() => onView(v)}
                className={cn(
                  "flex size-7 items-center justify-center rounded transition-colors pointer-coarse:size-10",
                  view === v ? "bg-surface-active text-text" : "text-text-muted hover:text-text",
                )}
              >
                <Icon className="size-3.5" aria-hidden />
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function StatusTab({
  active,
  onClick,
  label,
  count,
  hideWhenEmpty,
}: {
  active: boolean;
  onClick: () => void;
  label: string;
  count: number;
  hideWhenEmpty?: boolean;
}) {
  if (hideWhenEmpty && count === 0 && !active) return null;
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cn(
        "flex h-8 shrink-0 items-center gap-1.5 rounded-md px-3 text-[13px] font-medium transition-colors pointer-coarse:h-11",
        active ? "bg-accent/10 text-accent" : "text-text-secondary hover:bg-surface-hover hover:text-text",
      )}
    >
      {label}
      <span className={cn("text-xs tabular-nums", active ? "text-accent/80" : "text-text-muted")}>{count}</span>
    </button>
  );
}

// ─── Progressive batching ───────────────────────────────────────────────────

const POSTER_BATCH = 48;
const LIST_BATCH = 50;

function findScrollRoot(el: Element): Element | null {
  let cur = el.parentElement;
  while (cur) {
    const { overflowY } = getComputedStyle(cur);
    if (overflowY === "auto" || overflowY === "scroll") return cur;
    cur = cur.parentElement;
  }
  return null;
}

/**
 * Incrementally reveals entries in fixed-size batches as a bottom sentinel
 * nears the scroll container (or viewport). Resets synchronously to the initial
 * batch whenever `entries` changes so tab switches, sorts, and filters stay O(1).
 */
function useProgressiveBatch<T>(entries: readonly T[], batchSize: number) {
  const [batch, setBatch] = useState(() => ({ entries, count: batchSize }));
  const visibleCount = batch.entries === entries ? batch.count : batchSize;
  if (batch.entries !== entries) {
    setBatch({ entries, count: batchSize });
  }

  const hasMore = visibleCount < entries.length;
  const sentinelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!hasMore) return;
    const el = sentinelRef.current;
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") {
      setBatch({ entries, count: entries.length });
      return;
    }
    const io = new IntersectionObserver(
      (es) => {
        if (es.some((e) => e.isIntersecting)) {
          setBatch((prev) => ({
            entries,
            count: Math.min(entries.length, (prev.entries === entries ? prev.count : batchSize) + batchSize),
          }));
        }
      },
      { root: findScrollRoot(el), rootMargin: "600px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [hasMore, entries, batchSize, visibleCount]);

  const visibleEntries = useMemo(() => entries.slice(0, visibleCount), [entries, visibleCount]);
  return { visibleEntries, hasMore, sentinelRef };
}

// ─── Grid ───────────────────────────────────────────────────────────────────

const PosterGrid = memo(function PosterGrid({
  entries,
  hideStatus,
}: {
  entries: MediaListEntry[];
  hideStatus?: boolean;
}) {
  const { visibleEntries, hasMore, sentinelRef } = useProgressiveBatch(entries, POSTER_BATCH);
  return (
    <>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(148px,1fr))] gap-x-4 gap-y-7">
        {visibleEntries.map((e) => (
          <PosterCard key={e.id} entry={e} hideStatus={hideStatus} quickMark />
        ))}
      </div>
      {hasMore ? <div ref={sentinelRef} aria-hidden className="h-px" /> : null}
    </>
  );
});

/** "All": one shelf per status, each linking to its full tab. */
const Overview = memo(function Overview({
  sections,
  onSeeAll,
}: {
  sections: { status: MediaListStatus; entries: MediaListEntry[] }[];
  onSeeAll: (s: MediaListStatus) => void;
}) {
  return (
    <div className="space-y-10">
      {sections.map((sec, i) => (
        <Rise key={sec.status} i={i}>
          <Shelf
            title={statusLabel(sec.status)}
            count={sec.entries.length}
            action={
              <button
                type="button"
                onClick={() => onSeeAll(sec.status)}
                className="inline-flex h-7 pointer-coarse:h-10 items-center gap-1 rounded-md px-2 text-xs font-medium text-text-secondary transition-colors hover:bg-surface-hover hover:text-text"
              >
                See all
                <ArrowRight className="size-3.5" aria-hidden />
              </button>
            }
          >
            {sec.entries.slice(0, 24).map((e) => (
              <div key={e.id} className="w-[148px] shrink-0">
                <PosterCard entry={e} hideStatus quickMark />
              </div>
            ))}
          </Shelf>
        </Rise>
      ))}
    </div>
  );
});

// ─── List (§36: dense, scannable) ───────────────────────────────────────────

/** Columns that sort when clicked; the rest are plain labels. */
const COLUMNS: { label: string; sort?: SortKey; className: string }[] = [
  { label: "Title", sort: "title", className: "min-w-0 flex-1" },
  { label: "Progress", sort: "progress", className: "w-[220px] shrink-0" },
  { label: "Score", sort: "score", className: "w-[64px] shrink-0 text-right" },
  { label: "AniList", sort: "rating", className: "hidden w-[64px] shrink-0 text-right @4xl:block" },
  { label: "Updated", sort: "updated", className: "hidden w-[84px] shrink-0 text-right @3xl:block" },
];

const ListView = memo(function ListView({
  entries,
  hideStatus,
  sort,
  onSort,
}: {
  entries: MediaListEntry[];
  hideStatus?: boolean;
  sort: SortKey;
  onSort: (s: SortKey) => void;
}) {
  const { visibleEntries, hasMore, sentinelRef } = useProgressiveBatch(entries, LIST_BATCH);
  return (
    <>
      <div className="overflow-hidden rounded-lg border border-border bg-surface" role="table">
        <div className="flex items-center gap-4 border-b border-border px-3 py-2" role="row">
          {COLUMNS.map((c) => (
            <div key={c.label} className={c.className} role="columnheader" aria-sort={c.sort === sort ? "descending" : undefined}>
              {c.sort ? (
                <button
                  type="button"
                  onClick={() => onSort(c.sort!)}
                  className={cn(
                    "inline-flex items-center gap-0.5 text-[11px] font-semibold uppercase tracking-wide transition-colors",
                    c.sort === sort ? "text-text" : "text-text-muted hover:text-text-secondary",
                  )}
                >
                  {c.label}
                  {c.sort === sort ? <ChevronUp className="size-3 rotate-180" aria-hidden /> : null}
                </button>
              ) : (
                <span className="toki-section-title">{c.label}</span>
              )}
            </div>
          ))}
        </div>
        <div role="rowgroup">
          {visibleEntries.map((e) => (
            <ListRow key={e.id} entry={e} hideStatus={hideStatus} />
          ))}
        </div>
      </div>
      {hasMore ? <div ref={sentinelRef} aria-hidden className="h-px" /> : null}
    </>
  );
});

function ListRow({
  entry,
  hideStatus,
}: {
  entry: MediaListEntry;
  hideStatus?: boolean;
}) {
  const m = entry.media;
  const title = mediaDisplayTitle(m);
  const ratio = progressRatio(entry);
  const score = userScore10(entry);
  const hover = useAnimeHoverCard(m);
  const airing = m.nextAiringEpisode;
  const meta = [
    m.format?.replace(/_/g, " "),
    m.season && m.seasonYear ? seasonLabel(m.season, m.seasonYear) : m.seasonYear,
    m.genres?.slice(0, 2).join(", "),
  ].filter(Boolean);

  return (
    <div
      {...animeTarget(m)}
      role="row"
      className="flex items-center gap-4 border-b border-border px-3 py-2 transition-colors last:border-b-0 hover:bg-surface-hover"
    >
      <div role="cell" className="flex min-w-0 flex-1 items-center gap-3">
        <Link to="/media/$id" params={{ id: String(m.id) }} tabIndex={-1} aria-hidden className="shrink-0" {...hover.trigger}>
          <Cover entry={entry} size="medium" className="h-14 w-10 rounded" />
        </Link>
        {hover.card}
        <div className="min-w-0">
          <div className="flex min-w-0 items-center gap-2">
            <Link
              to="/media/$id"
              params={{ id: String(m.id) }}
              className="truncate text-[13px] font-semibold text-text transition-colors hover:text-accent"
            >
              {title}
            </Link>
            <NewBadge count={newEpisodes(entry)} className="shrink-0" />
          </div>
          <div className="mt-0.5 flex min-w-0 items-center gap-2 text-xs text-text-muted">
            {hideStatus ? null : <StatusLabel status={entry.status} className="shrink-0" />}
            {meta.length ? <span className="truncate">{meta.join(" · ")}</span> : null}
          </div>
        </div>
      </div>

      <div role="cell" className="w-[220px] shrink-0">
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex items-baseline justify-between gap-2 text-xs tabular-nums">
              <span className="text-text-secondary">
                {entry.progress}
                <span className="text-text-muted"> / {m.episodes ?? "?"}</span>
              </span>
              {airing?.timeUntilAiring != null && isInProgress(entry) ? (
                <span className="truncate text-text-muted">next {formatTimeUntil(airing.timeUntilAiring)}</span>
              ) : null}
            </div>
            {ratio != null ? <ProgressBar ratio={ratio} label={`${title} progress`} /> : <div className="h-1 rounded-full bg-border" />}
          </div>
          {canMarkNext(entry) ? (
            <MarkWatchedButton entry={entry} className="w-[72px] justify-center" />
          ) : (
            <span className="w-[72px] shrink-0" aria-hidden />
          )}
        </div>
      </div>

      <div role="cell" className="w-[64px] shrink-0 text-right text-[13px] tabular-nums">
        {score != null ? (
          <span className="font-semibold text-text">
            <span className="text-accent">★</span> {formatScore(score)}
          </span>
        ) : (
          <span className="text-text-muted">—</span>
        )}
      </div>
      <div role="cell" className="hidden w-[64px] shrink-0 text-right text-[13px] tabular-nums text-text-secondary @4xl:block">
        {m.averageScore != null ? (m.averageScore / 10).toFixed(1) : <span className="text-text-muted">—</span>}
      </div>
      <div role="cell" className="hidden w-[84px] shrink-0 text-right text-xs tabular-nums text-text-muted @3xl:block">
        {entry.updatedAt ? formatTimeAgo(entry.updatedAt) : "—"}
      </div>
    </div>
  );
}

// ─── Empty states ───────────────────────────────────────────────────────────

const EMPTY_COPY: Record<MediaListStatus, { title: string; body: string }> = {
  CURRENT: { title: "Nothing on the go", body: "Start something and it'll show up here, with new episodes flagged." },
  REPEATING: { title: "No rewatches right now", body: "Rewatching an old favourite? Set its status to Rewatching." },
  PLANNING: { title: "Your backlog is empty", body: "Save shows you want to get to — they'll wait for you here." },
  COMPLETED: { title: "Nothing finished yet", body: "Shows you complete land here, with your score." },
  PAUSED: { title: "Nothing on hold", body: "Shows you pause keep your place here until you're back." },
  DROPPED: { title: "Nothing dropped", body: "Every show you've started is still in the running." },
};

function EmptyLibrary({
  query,
  status,
  libraryEmpty,
  onClear,
}: {
  query: string;
  status?: MediaListStatus;
  libraryEmpty: boolean;
  onClear: () => void;
}) {
  const copy = query
    ? { title: `Nothing matches “${query}”`, body: "Not on your list — but it might be on AniList." }
    : libraryEmpty || !status
      ? { title: "Your library is empty — let's fix that.", body: "Add a few shows and they'll live here, with your progress and scores." }
      : EMPTY_COPY[status];
  return (
    <section className="toki-step-in mx-auto max-w-md py-16 text-center">
      <h2 className="text-[22px] font-semibold tracking-tight text-text">{copy.title}</h2>
      <p className="mt-2 text-[15px] leading-relaxed text-text-secondary">{copy.body}</p>
      <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
        <Link
          to="/search"
          search={query ? { q: query } : {}}
          className="inline-flex h-10 items-center gap-2 rounded-md bg-accent px-5 text-sm font-semibold text-accent-fg transition-opacity hover:opacity-90"
        >
          <Search className="size-4" aria-hidden />
          {query ? "Search AniList" : "Find something to watch"}
        </Link>
        {query ? (
          <button
            type="button"
            onClick={onClear}
            className="inline-flex h-10 items-center rounded-md px-4 text-sm font-medium text-text-secondary transition-colors hover:bg-surface-hover hover:text-text"
          >
            Clear filter
          </button>
        ) : null}
      </div>
    </section>
  );
}
