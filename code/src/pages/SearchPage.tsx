import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { ArrowLeft, Search, SlidersHorizontal, X } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useAnimeHoverCard } from "@/components/AnimeHoverCard";
import { animeTarget } from "@/components/AnimeMenu";
import { Cover, PosterSkeletonGrid, StatusLabel } from "@/components/anime";
import { CategoryGrid } from "@/components/CategoryGrid";
import { PageHeader } from "@/components/PageHeader";
import { PlanWatchButtons } from "@/components/PlanWatchButtons";
import { mediaDisplayTitle } from "@/lib/anilist/api";
import {
  activeFilterCount,
  type BrowseFilters,
  type BrowseSort,
  type CategoryTile,
  COUNTRIES,
  compact,
  effectiveSort,
  FORMATS,
  GENRE_TILES,
  MIN_YEAR,
  maxYear,
  nextSeason,
  SEASONS,
  SORTS,
  SOURCES,
  STATUSES,
  seasonLabel,
  seasonOf,
  type TagInfo,
  THEME_TILES,
} from "@/lib/anilist/browse";
import {
  useBrowseAnime,
  useCatalogue,
  useSaveListEntry,
} from "@/lib/anilist/hooks";
import type {
  Media,
  MediaListEntry,
  MediaListStatus,
} from "@/lib/anilist/types";
import { mediaStatusLabel } from "@/lib/discover/discord";
import { useListedMap } from "@/lib/discover/hooks";
import { cn } from "@/lib/utils";

// ─── Categories: one click to a curated filter set ──────────────────────────

type Category = { key: string; label: string; filters: BrowseFilters };

function categories(): Category[] {
  const now = seasonOf();
  const next = nextSeason();
  const year = now.year;
  return [
    { key: "trending", label: "Trending now", filters: { sort: "trending" } },
    {
      key: "season",
      label: `This season · ${seasonLabel(now.season, now.year)}`,
      filters: {
        season: now.season,
        yearFrom: now.year,
        yearTo: now.year,
        sort: "popularity",
      },
    },
    {
      key: "next",
      label: `Next season · ${seasonLabel(next.season, next.year)}`,
      filters: {
        season: next.season,
        yearFrom: next.year,
        yearTo: next.year,
        sort: "popularity",
      },
    },
    {
      key: "airing",
      label: "Airing",
      filters: { status: "RELEASING", sort: "popularity" },
    },
    {
      key: "upcoming",
      label: "Upcoming",
      filters: { status: "NOT_YET_RELEASED", sort: "popularity" },
    },
    { key: "top", label: "Top rated", filters: { sort: "score" } },
    {
      key: "popular",
      label: "All-time popular",
      filters: { sort: "popularity" },
    },
    {
      key: "year",
      label: `Best of ${year - 1}`,
      filters: { yearFrom: year - 1, yearTo: year - 1, sort: "score" },
    },
    {
      key: "movies",
      label: "Movies",
      filters: { formats: ["MOVIE"], sort: "popularity" },
    },
    {
      key: "short",
      label: "Short & sweet",
      filters: { epMax: 13, formats: ["TV"], scoreMin: 75, sort: "score" },
    },
    {
      key: "long",
      label: "Long runners",
      filters: { epMin: 100, sort: "popularity" },
    },
    {
      key: "donghua",
      label: "Donghua",
      filters: { country: "CN", sort: "popularity" },
    },
  ];
}

const DECADES: { label: string; from: number; to: number }[] = [
  { label: "2020s", from: 2020, to: 2029 },
  { label: "2010s", from: 2010, to: 2019 },
  { label: "2000s", from: 2000, to: 2009 },
  { label: "1990s", from: 1990, to: 1999 },
  { label: "1980s", from: 1980, to: 1989 },
  { label: "1970s", from: 1970, to: 1979 },
  { label: "Before 1970", from: MIN_YEAR, to: 1969 },
];

const SCORE_STEPS = [50, 60, 70, 75, 80, 85, 90];

function sameFilters(a: BrowseFilters, b: BrowseFilters): boolean {
  const norm = (f: BrowseFilters) => {
    const { q: _q, ...rest } = compact(f);
    return JSON.stringify(
      Object.entries(rest).sort(([x], [y]) => x.localeCompare(y)),
    );
  };
  return norm(a) === norm(b);
}

// ─── Page ───────────────────────────────────────────────────────────────────

/** Touch screens don't get autofocus: it would throw the keyboard up on arrival. */
export function SearchPage() {
  const filters = useSearch({ from: "/authed/search" });
  const navigate = useNavigate({ from: "/search" });
  const browse = useBrowseAnime(filters);
  const listed = useListedMap();
  const filterCount = activeFilterCount(filters);
  const [panelOpen, setPanelOpen] = useState(filterCount > 0);
  const cats = useMemo(categories, []);

  const update = useCallback(
    (patch: Partial<BrowseFilters>, replace = false) => {
      void navigate({
        search: (prev: BrowseFilters) => compact({ ...prev, ...patch }),
        replace,
      });
    },
    [navigate],
  );

  // Typing is local and debounced into the URL (replace, so history isn't spammed).
  const [text, setText] = useState(filters.q ?? "");
  useEffect(() => setText(filters.q ?? ""), [filters.q]);
  useEffect(() => {
    if (text.trim() === (filters.q ?? "")) return;
    const t = setTimeout(
      () => update({ q: text.trim() || undefined }, true),
      300,
    );
    return () => clearTimeout(t);
  }, [text, filters.q, update]);

  function setAll(next: BrowseFilters) {
    void navigate({ search: compact({ q: filters.q, ...next }) });
  }

  const media = useMemo(() => {
    const seen = new Set<number>();
    return (browse.data?.pages ?? [])
      .flatMap((p) => p.media)
      .filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
  }, [browse.data]);

  // Infinite scroll: fetch the next page as the sentinel nears the viewport.
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sentinel.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (es) => {
        if (
          es[0]?.isIntersecting &&
          browse.hasNextPage &&
          !browse.isFetchingNextPage
        ) {
          void browse.fetchNextPage();
        }
      },
      { rootMargin: "600px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [browse.hasNextPage, browse.isFetchingNextPage, browse.fetchNextPage]);

  const sort = effectiveSort(filters);
  const activeCat = cats.find((c) => sameFilters(c.filters, filters))?.key;
  // Nothing typed or narrowed: show the category tiles above popular picks.
  const landing = !filters.q && filterCount === 0 && !filters.sort;
  const openTile = singleCategory(filters);

  function openCategory(t: CategoryTile) {
    setAll(t.kind === "genre" ? { genres: [t.name] } : { tags: [t.name] });
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-[1440px] space-y-5 px-6 py-6 @5xl:px-8">
        <PageHeader
          title="Browse"
          subtitle="Every anime on AniList — filter by genre, tag, year, season and more."
        />

        {/* Query bar */}
        <div className="flex flex-wrap items-center gap-2">
          <label className="relative min-w-[240px] flex-1">
            <span className="sr-only">Search AniList</span>
            <Search
              className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-text-muted"
              aria-hidden
            />
            <input
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) =>
                e.key === "Enter" &&
                update({ q: text.trim() || undefined }, true)
              }
              placeholder="Search titles in any language…"
              className="h-11 w-full rounded-md border border-border-control bg-surface pl-10 pr-9 text-[15px] text-text placeholder:text-text-muted"
            />
            {text ? (
              <button
                type="button"
                onClick={() => {
                  setText("");
                  update({ q: undefined }, true);
                }}
                className="absolute right-2 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded text-text-muted hover:text-text"
                aria-label="Clear search"
              >
                <X className="size-4" aria-hidden />
              </button>
            ) : null}
          </label>
          <label>
            <span className="sr-only">Sort</span>
            <select
              value={sort}
              onChange={(e) => update({ sort: e.target.value as BrowseSort })}
              className="h-11 rounded-md border border-border-control bg-surface px-3 text-sm text-text"
            >
              {SORTS.filter((s) => s.key !== "relevance" || filters.q).map(
                (s) => (
                  <option key={s.key} value={s.key}>
                    {s.label}
                  </option>
                ),
              )}
            </select>
          </label>
          <button
            type="button"
            onClick={() => setPanelOpen((o) => !o)}
            aria-expanded={panelOpen}
            className={cn(
              "inline-flex h-11 items-center gap-2 rounded-md border px-3.5 text-sm font-medium transition-colors",
              panelOpen
                ? "border-accent/50 bg-accent/10 text-accent"
                : "border-border-control bg-surface text-text-secondary hover:bg-surface-hover hover:text-text",
            )}
          >
            <SlidersHorizontal className="size-4" aria-hidden />
            Filters
            {filterCount ? (
              <span className="rounded bg-accent px-1.5 text-[11px] font-bold tabular-nums text-accent-fg">
                {filterCount}
              </span>
            ) : null}
          </button>
        </div>

        {/* Categories & decades */}
        <div className="space-y-2">
          <div className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-1">
            {cats.map((c) => (
              <Pill
                key={c.key}
                active={activeCat === c.key}
                onClick={() => setAll(activeCat === c.key ? {} : c.filters)}
              >
                {c.label}
              </Pill>
            ))}
          </div>
          <div className="-mx-1 flex items-center gap-1.5 overflow-x-auto px-1 pb-1">
            <span className="toki-label mr-1 shrink-0">Era</span>
            {DECADES.map((d) => {
              const active =
                filters.yearFrom === d.from && filters.yearTo === d.to;
              return (
                <Pill
                  key={d.label}
                  size="sm"
                  active={active}
                  onClick={() =>
                    update(
                      active
                        ? { yearFrom: undefined, yearTo: undefined }
                        : { yearFrom: d.from, yearTo: d.to, season: undefined },
                    )
                  }
                >
                  {d.label}
                </Pill>
              );
            })}
          </div>
        </div>

        {panelOpen ? <FilterPanel filters={filters} update={update} /> : null}

        {openTile ? (
          <CategoryHeader tile={openTile} onBack={() => setAll({})} />
        ) : (
          <ActiveFilters
            filters={filters}
            update={update}
            clear={() => setAll({})}
          />
        )}

        {landing ? (
          <>
            <CategoryGrid onPick={openCategory} />
            <h2 className="toki-section-title pt-2">Popular right now</h2>
          </>
        ) : null}

        {browse.isError ? (
          <p
            className="rounded-md border border-error/40 bg-error/10 px-3 py-2 text-sm text-error"
            role="alert"
          >
            {(browse.error as Error)?.message ?? "Search failed."}
          </p>
        ) : null}

        {browse.isLoading ? (
          <PosterSkeletonGrid count={18} />
        ) : media.length === 0 && !browse.isFetching ? (
          <section className="rounded-lg border border-border bg-surface px-6 py-14 text-center">
            <div className="toki-section-title">No matches</div>
            <p className="mt-2 text-sm text-text-secondary">
              Nothing on AniList fits all of those filters. Try loosening a few.
            </p>
            {filterCount ? (
              <button
                type="button"
                onClick={() => setAll({})}
                className="toki-btn mt-5"
              >
                Clear filters
              </button>
            ) : null}
          </section>
        ) : (
          <div
            className={cn(
              "grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-x-4 gap-y-7 transition-opacity",
              browse.isPlaceholderData && "opacity-60",
            )}
          >
            {media.map((m) => (
              <ResultCard key={m.id} media={m} listed={listed.get(m.id)} />
            ))}
          </div>
        )}

        <div
          ref={sentinel}
          className="flex h-12 items-center justify-center text-sm text-text-muted"
        >
          {browse.isFetchingNextPage
            ? "Loading more…"
            : !browse.hasNextPage && media.length > 0
              ? "That's everything."
              : null}
        </div>
      </div>
    </div>
  );
}

// ─── Category view ──────────────────────────────────────────────────────────

/** The open category when the view is exactly one genre or one tag (sort aside). */
function singleCategory(f: BrowseFilters): CategoryTile | null {
  const { sort: _s, ...rest } = compact(f);
  const keys = Object.keys(rest);
  if (keys.length !== 1) return null;
  if (rest.genres?.length === 1) {
    const name = rest.genres[0];
    return (
      GENRE_TILES.find((t) => t.name === name) ?? {
        kind: "genre",
        name,
        label: name,
      }
    );
  }
  if (rest.tags?.length === 1) {
    const name = rest.tags[0];
    return (
      THEME_TILES.find((t) => t.name === name) ?? {
        kind: "tag",
        name,
        label: name,
      }
    );
  }
  return null;
}

function CategoryHeader({
  tile,
  onBack,
}: {
  tile: CategoryTile;
  onBack: () => void;
}) {
  const catalogue = useCatalogue();
  const description =
    tile.kind === "tag"
      ? catalogue.data?.tags.find((t) => t.name === tile.name)?.description
      : null;
  return (
    <div className="space-y-1.5">
      <button
        type="button"
        onClick={onBack}
        className="inline-flex items-center gap-1.5 text-xs font-medium text-text-muted transition-colors hover:text-text"
      >
        <ArrowLeft className="size-3.5" aria-hidden />
        All categories
      </button>
      <h2 className="text-xl font-semibold text-text">{tile.label}</h2>
      {description ? (
        <p className="max-w-2xl text-sm text-text-secondary">{description}</p>
      ) : null}
    </div>
  );
}

// ─── Filter panel ───────────────────────────────────────────────────────────

type Update = (patch: Partial<BrowseFilters>, replace?: boolean) => void;

function FilterPanel({
  filters: f,
  update,
}: {
  filters: BrowseFilters;
  update: Update;
}) {
  const catalogue = useCatalogue();
  const years = useMemo(() => {
    const out: number[] = [];
    for (let y = maxYear(); y >= MIN_YEAR; y--) out.push(y);
    return out;
  }, []);
  const genres = (catalogue.data?.genres ?? []).filter(
    (g) => f.adult || g !== "Hentai",
  );

  return (
    <section className="space-y-6 rounded-lg border border-border bg-surface p-5">
      <Field label="Genres" hint="Click once to include, twice to exclude.">
        <div className="flex flex-wrap gap-1.5">
          {catalogue.isLoading ? (
            <span className="text-sm text-text-muted">Loading genres…</span>
          ) : null}
          {genres.map((g) => (
            <TriChip
              key={g}
              label={g}
              state={
                f.genres?.includes(g)
                  ? "in"
                  : f.xgenres?.includes(g)
                    ? "out"
                    : "off"
              }
              onCycle={(next) =>
                update(
                  triPatch(g, next, f.genres, f.xgenres, "genres", "xgenres"),
                )
              }
            />
          ))}
        </div>
      </Field>

      <TagPicker
        filters={f}
        update={update}
        tags={catalogue.data?.tags ?? []}
        loading={catalogue.isLoading}
      />

      <div className="grid gap-6 md:grid-cols-2 xl:grid-cols-4">
        <Field label="Year">
          <div className="flex items-center gap-2">
            <select
              value={f.yearFrom ?? ""}
              onChange={(e) => {
                const v = e.target.value ? Number(e.target.value) : undefined;
                update({
                  yearFrom: v,
                  yearTo:
                    v != null && f.yearTo != null && f.yearTo < v
                      ? v
                      : f.yearTo,
                });
              }}
              className="toki-field-sm flex-1"
              aria-label="From year"
            >
              <option value="">Any</option>
              {years.map((y) => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </select>
            <span className="text-text-muted">–</span>
            <select
              value={f.yearTo ?? ""}
              onChange={(e) => {
                const v = e.target.value ? Number(e.target.value) : undefined;
                update({
                  yearTo: v,
                  yearFrom:
                    v != null && f.yearFrom != null && f.yearFrom > v
                      ? v
                      : f.yearFrom,
                });
              }}
              className="toki-field-sm flex-1"
              aria-label="To year"
            >
              <option value="">Any</option>
              {years.map((y) => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </select>
          </div>
        </Field>

        <Field label="Season">
          <div className="flex flex-wrap gap-1.5">
            {SEASONS.map((s) => (
              <Pill
                key={s.value}
                size="sm"
                active={f.season === s.value}
                onClick={() =>
                  update({ season: f.season === s.value ? undefined : s.value })
                }
              >
                {s.label}
              </Pill>
            ))}
          </div>
        </Field>

        <Field label="Airing status">
          <div className="flex flex-wrap gap-1.5">
            {STATUSES.map((s) => (
              <Pill
                key={s.value}
                size="sm"
                active={f.status === s.value}
                onClick={() =>
                  update({ status: f.status === s.value ? undefined : s.value })
                }
              >
                {s.label}
              </Pill>
            ))}
          </div>
        </Field>

        <Field label="Format">
          <div className="flex flex-wrap gap-1.5">
            {FORMATS.map((o) => {
              const on = f.formats?.includes(o.value) ?? false;
              return (
                <Pill
                  key={o.value}
                  size="sm"
                  active={on}
                  onClick={() =>
                    update({
                      formats: on
                        ? f.formats!.filter((x) => x !== o.value)
                        : [...(f.formats ?? []), o.value],
                    })
                  }
                >
                  {o.label}
                </Pill>
              );
            })}
          </div>
        </Field>

        <Field label="Minimum score">
          <select
            value={f.scoreMin ?? ""}
            onChange={(e) =>
              update({
                scoreMin: e.target.value ? Number(e.target.value) : undefined,
              })
            }
            className="toki-field-sm w-full"
          >
            <option value="">Any</option>
            {SCORE_STEPS.map((s) => (
              <option key={s} value={s}>
                ★ {(s / 10).toFixed(1)}+
              </option>
            ))}
          </select>
        </Field>

        <Field label="Episodes">
          <div className="flex items-center gap-2">
            <NumberInput
              value={f.epMin}
              placeholder="Min"
              onChange={(v) => update({ epMin: v }, true)}
              label="Minimum episodes"
            />
            <span className="text-text-muted">–</span>
            <NumberInput
              value={f.epMax}
              placeholder="Max"
              onChange={(v) => update({ epMax: v }, true)}
              label="Maximum episodes"
            />
          </div>
        </Field>

        <Field label="Source material">
          <select
            value={f.source ?? ""}
            onChange={(e) => update({ source: e.target.value || undefined })}
            className="toki-field-sm w-full"
          >
            <option value="">Any</option>
            {SOURCES.map((s) => (
              <option key={s.value} value={s.value}>
                {s.label}
              </option>
            ))}
          </select>
        </Field>

        <Field label="Country">
          <select
            value={f.country ?? ""}
            onChange={(e) =>
              update({
                country: (e.target.value ||
                  undefined) as BrowseFilters["country"],
              })
            }
            className="toki-field-sm w-full"
          >
            <option value="">Any</option>
            {COUNTRIES.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        </Field>

        <Field label="Your list">
          <div className="flex flex-wrap gap-1.5">
            <Pill
              size="sm"
              active={!f.onList}
              onClick={() => update({ onList: undefined })}
            >
              Any
            </Pill>
            <Pill
              size="sm"
              active={f.onList === "hide"}
              onClick={() => update({ onList: "hide" })}
            >
              Not on my list
            </Pill>
            <Pill
              size="sm"
              active={f.onList === "only"}
              onClick={() => update({ onList: "only" })}
            >
              On my list
            </Pill>
          </div>
        </Field>

        <Field label="Adult content">
          <label className="inline-flex items-center gap-2 text-sm text-text-secondary">
            <input
              type="checkbox"
              checked={f.adult ?? false}
              onChange={(e) => update({ adult: e.target.checked || undefined })}
              className="accent-[var(--color-accent)]"
            />
            Include 18+ titles
          </label>
        </Field>
      </div>
    </section>
  );
}

function TagPicker({
  filters: f,
  update,
  tags,
  loading,
}: {
  filters: BrowseFilters;
  update: Update;
  tags: TagInfo[];
  loading: boolean;
}) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("");
  const chosen = new Set([...(f.tags ?? []), ...(f.xtags ?? [])]);
  const visible = useMemo(
    () => tags.filter((t) => f.adult || !t.isAdult),
    [tags, f.adult],
  );
  const categories = useMemo(
    () => [...new Set(visible.map((t) => t.category.split("-")[0]))].sort(),
    [visible],
  );
  const q = query.trim().toLowerCase();
  const matches =
    q || category
      ? visible
          .filter((t) => !chosen.has(t.name))
          .filter((t) => !category || t.category.startsWith(category))
          .filter((t) => !q || t.name.toLowerCase().includes(q))
          .slice(0, 60)
      : [];

  const toggle = (name: string, next: TriState) =>
    update(triPatch(name, next, f.tags, f.xtags, "tags", "xtags"));

  return (
    <Field
      label="Tags"
      hint={`${visible.length || "…"} themes, settings and tropes. Click a chosen tag to flip it to excluded.`}
    >
      <div className="space-y-3">
        {chosen.size ? (
          <div className="flex flex-wrap gap-1.5">
            {[...chosen].map((name) => {
              const state: TriState = f.tags?.includes(name) ? "in" : "out";
              return (
                <span key={name} className="inline-flex items-center">
                  <TriChip
                    label={name}
                    state={state}
                    onCycle={(next) => toggle(name, next)}
                  />
                  <button
                    type="button"
                    onClick={() => toggle(name, "off")}
                    className="-ml-1 flex size-6 items-center justify-center rounded text-text-muted hover:text-text"
                    aria-label={`Remove ${name}`}
                  >
                    <X className="size-3" aria-hidden />
                  </button>
                </span>
              );
            })}
          </div>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              loading
                ? "Loading tags…"
                : "Find a tag — e.g. time travel, isekai, found family"
            }
            className="toki-field-sm min-w-[220px] flex-1"
            disabled={loading}
          />
          <select
            value={category}
            onChange={(e) => setCategory(e.target.value)}
            className="toki-field-sm"
            aria-label="Tag category"
          >
            <option value="">All categories</option>
            {categories.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </div>
        {matches.length ? (
          <div className="flex max-h-48 flex-wrap gap-1.5 overflow-y-auto">
            {matches.map((t) => (
              <button
                key={t.name}
                type="button"
                title={t.description ?? undefined}
                onClick={() => toggle(t.name, "in")}
                className="rounded-md border border-border bg-bg px-2 py-1 text-xs text-text-secondary transition-colors hover:border-accent/50 hover:text-text"
              >
                {t.name}
              </button>
            ))}
          </div>
        ) : q ? (
          <p className="text-xs text-text-muted">No tags match “{query}”.</p>
        ) : null}
      </div>
    </Field>
  );
}

function ActiveFilters({
  filters: f,
  update,
  clear,
}: {
  filters: BrowseFilters;
  update: Update;
  clear: () => void;
}) {
  const chips: {
    key: string;
    label: string;
    remove: () => void;
    excluded?: boolean;
  }[] = [];
  for (const g of f.genres ?? [])
    chips.push({
      key: `g:${g}`,
      label: g,
      remove: () => update({ genres: f.genres!.filter((x) => x !== g) }),
    });
  for (const g of f.xgenres ?? [])
    chips.push({
      key: `xg:${g}`,
      label: g,
      excluded: true,
      remove: () => update({ xgenres: f.xgenres!.filter((x) => x !== g) }),
    });
  for (const t of f.tags ?? [])
    chips.push({
      key: `t:${t}`,
      label: t,
      remove: () => update({ tags: f.tags!.filter((x) => x !== t) }),
    });
  for (const t of f.xtags ?? [])
    chips.push({
      key: `xt:${t}`,
      label: t,
      excluded: true,
      remove: () => update({ xtags: f.xtags!.filter((x) => x !== t) }),
    });
  for (const fm of f.formats ?? [])
    chips.push({
      key: `f:${fm}`,
      label: FORMATS.find((o) => o.value === fm)?.label ?? fm,
      remove: () => update({ formats: f.formats!.filter((x) => x !== fm) }),
    });
  if (f.yearFrom != null || f.yearTo != null) {
    const label =
      f.yearFrom === f.yearTo
        ? String(f.yearFrom)
        : f.yearFrom == null
          ? `Up to ${f.yearTo}`
          : f.yearTo == null
            ? `${f.yearFrom} onward`
            : `${f.yearFrom}–${f.yearTo}`;
    chips.push({
      key: "year",
      label,
      remove: () => update({ yearFrom: undefined, yearTo: undefined }),
    });
  }
  if (f.season)
    chips.push({
      key: "season",
      label: seasonLabel(f.season),
      remove: () => update({ season: undefined }),
    });
  if (f.status)
    chips.push({
      key: "status",
      label: STATUSES.find((s) => s.value === f.status)!.label,
      remove: () => update({ status: undefined }),
    });
  if (f.scoreMin)
    chips.push({
      key: "score",
      label: `★ ${(f.scoreMin / 10).toFixed(1)}+`,
      remove: () => update({ scoreMin: undefined }),
    });
  if (f.epMin != null || f.epMax != null)
    chips.push({
      key: "eps",
      label:
        f.epMin != null && f.epMax != null
          ? `${f.epMin}–${f.epMax} eps`
          : f.epMin != null
            ? `${f.epMin}+ eps`
            : `≤ ${f.epMax} eps`,
      remove: () => update({ epMin: undefined, epMax: undefined }),
    });
  if (f.source)
    chips.push({
      key: "source",
      label: SOURCES.find((s) => s.value === f.source)!.label,
      remove: () => update({ source: undefined }),
    });
  if (f.country)
    chips.push({
      key: "country",
      label: COUNTRIES.find((c) => c.value === f.country)!.label,
      remove: () => update({ country: undefined }),
    });
  if (f.onList)
    chips.push({
      key: "onList",
      label: f.onList === "hide" ? "Not on my list" : "On my list",
      remove: () => update({ onList: undefined }),
    });
  if (f.adult)
    chips.push({
      key: "adult",
      label: "18+ included",
      remove: () => update({ adult: undefined }),
    });

  if (!chips.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {chips.map((c) => (
        <button
          key={c.key}
          type="button"
          onClick={c.remove}
          className={cn(
            "inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium pointer-coarse:h-10 pointer-coarse:px-3",
            c.excluded
              ? "bg-error/10 text-error line-through decoration-error/50"
              : "bg-accent/10 text-accent",
          )}
          aria-label={`Remove filter ${c.excluded ? "not " : ""}${c.label}`}
        >
          {c.label}
          <X className="size-3" aria-hidden />
        </button>
      ))}
      <button
        type="button"
        onClick={clear}
        className="ml-1 text-xs font-medium text-text-muted hover:text-text"
      >
        Clear all
      </button>
    </div>
  );
}

// ─── Result card ────────────────────────────────────────────────────────────

function metaLine(m: Media): string {
  return [
    m.season && m.seasonYear
      ? seasonLabel(m.season, m.seasonYear)
      : (m.seasonYear ?? m.startDate?.year),
    m.format?.replace(/_/g, " "),
    m.episodes ? `${m.episodes} eps` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

function ResultCard({
  media,
  listed,
}: {
  media: Media;
  listed?: MediaListEntry;
}) {
  const title = mediaDisplayTitle(media);
  const save = useSaveListEntry();
  const [error, setError] = useState<string | null>(null);
  const studio = media.studios?.nodes?.[0]?.name;
  const hover = useAnimeHoverCard(media);

  async function add(status: MediaListStatus) {
    setError(null);
    try {
      await save.mutateAsync({ mediaId: media.id, status });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't update your list");
    }
  }

  return (
    <article {...animeTarget(media)} className="group flex min-w-0 flex-col">
      <Link
        to="/media/$id"
        params={{ id: String(media.id) }}
        className="relative block aspect-[2/3] overflow-hidden rounded-lg bg-surface-active ring-1 ring-border"
        aria-label={title}
        {...hover.trigger}
      >
        <Cover
          entry={{ media }}
          className="h-full w-full transition-transform duration-200 group-hover:scale-[1.02]"
        />
        {media.status === "RELEASING" || media.status === "NOT_YET_RELEASED" ? (
          <span
            className={cn(
              "absolute left-2 top-2 rounded px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-wide",
              media.status === "RELEASING"
                ? "bg-accent text-accent-fg"
                : "bg-info text-bg",
            )}
          >
            {mediaStatusLabel(media.status)}
          </span>
        ) : null}
        {media.averageScore ? (
          <span className="absolute right-2 top-2 rounded bg-bg/85 px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-text backdrop-blur">
            <span className="text-accent">★</span>{" "}
            {(media.averageScore / 10).toFixed(1)}
          </span>
        ) : null}
      </Link>
      {hover.card}

      <div className="mt-2 flex min-w-0 flex-1 flex-col gap-1">
        <Link
          to="/media/$id"
          params={{ id: String(media.id) }}
          className="toki-hit line-clamp-2 text-[13px] font-semibold leading-snug text-text transition-colors hover:text-accent"
        >
          {title}
        </Link>
        <div className="truncate text-[11px] tabular-nums text-text-muted">
          {metaLine(media)}
        </div>
        {studio || media.genres?.length ? (
          <div className="truncate text-[11px] text-text-muted">
            {[studio, ...(media.genres ?? []).slice(0, 2)]
              .filter(Boolean)
              .join(" · ")}
          </div>
        ) : null}

        <div className="mt-auto pt-1.5">
          {listed ? (
            <span className="text-[11px]">
              <StatusLabel status={listed.status} />
            </span>
          ) : (
            <PlanWatchButtons
              title={title}
              pending={save.isPending}
              onAdd={(st) => void add(st)}
            />
          )}
          {error ? (
            <p className="mt-1 text-[11px] text-error" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      </div>
    </article>
  );
}

// ─── Small pieces ───────────────────────────────────────────────────────────

type TriState = "in" | "out" | "off";

/** Move `name` between an include and an exclude list. */
function triPatch<K extends keyof BrowseFilters, X extends keyof BrowseFilters>(
  name: string,
  next: TriState,
  include: string[] | undefined,
  exclude: string[] | undefined,
  inKey: K,
  outKey: X,
): Partial<BrowseFilters> {
  const inc = (include ?? []).filter((x) => x !== name);
  const exc = (exclude ?? []).filter((x) => x !== name);
  if (next === "in") inc.push(name);
  if (next === "out") exc.push(name);
  return { [inKey]: inc, [outKey]: exc } as Partial<BrowseFilters>;
}

function TriChip({
  label,
  state,
  onCycle,
}: {
  label: string;
  state: TriState;
  onCycle: (next: TriState) => void;
}) {
  const next: TriState =
    state === "off" ? "in" : state === "in" ? "out" : "off";
  return (
    <button
      type="button"
      onClick={() => onCycle(next)}
      aria-pressed={state !== "off"}
      title={
        state === "in"
          ? "Included — click to exclude"
          : state === "out"
            ? "Excluded — click to clear"
            : "Click to include"
      }
      className={cn(
        "inline-flex h-7 items-center gap-1 rounded-md border px-2.5 text-xs font-medium transition-colors pointer-coarse:h-10 pointer-coarse:px-3",
        state === "in" && "border-accent/50 bg-accent/10 text-accent",
        state === "out" &&
          "border-error/40 bg-error/10 text-error line-through decoration-error/50",
        state === "off" &&
          "border-border bg-bg text-text-secondary hover:border-text-muted/40 hover:text-text",
      )}
    >
      {state === "in" ? "+" : state === "out" ? "−" : null}
      {label}
    </button>
  );
}

function Pill({
  active,
  onClick,
  children,
  size = "md",
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
  size?: "sm" | "md";
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "shrink-0 rounded-md border font-medium transition-colors",
        size === "md"
          ? "h-8 px-3 text-[13px] pointer-coarse:h-10"
          : "h-7 px-2.5 text-xs pointer-coarse:h-10 pointer-coarse:px-3",
        active
          ? "border-accent/50 bg-accent/10 text-accent"
          : "border-border bg-surface text-text-secondary hover:bg-surface-hover hover:text-text",
      )}
    >
      {children}
    </button>
  );
}

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-baseline gap-x-2">
        <span className="toki-label">{label}</span>
        {hint ? (
          <span className="text-[11px] text-text-muted">{hint}</span>
        ) : null}
      </div>
      {children}
    </div>
  );
}

/** Commits on blur/Enter so typing "120" doesn't fire three searches. */
function NumberInput({
  value,
  onChange,
  placeholder,
  label,
}: {
  value?: number;
  onChange: (v: number | undefined) => void;
  placeholder: string;
  label: string;
}) {
  const [draft, setDraft] = useState(value != null ? String(value) : "");
  useEffect(() => setDraft(value != null ? String(value) : ""), [value]);
  const commit = () => {
    const n = Number.parseInt(draft, 10);
    const v = Number.isFinite(n) && n > 0 ? n : undefined;
    if (v !== value) onChange(v);
    else setDraft(value != null ? String(value) : "");
  };
  return (
    <input
      type="number"
      min={1}
      inputMode="numeric"
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === "Enter" && commit()}
      placeholder={placeholder}
      aria-label={label}
      className="toki-field-sm w-full min-w-0"
    />
  );
}
