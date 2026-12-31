/**
 * The toolbar search: type and pick, without leaving the page. Your own list
 * answers instantly; AniList fills in below (debounced). Enter on nothing in
 * particular — or "See all results" — opens Browse with the query.
 *
 * One surface, command-palette style: the field widens on focus and the
 * results panel attaches straight underneath it. An empty field offers recent
 * searches and a few places to jump to.
 *
 * Ctrl/⌘+K focuses it from anywhere; ↑/↓ move, Enter opens, Esc clears then closes.
 */
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowRight,
  CalendarDays,
  CalendarRange,
  Clapperboard,
  Clock,
  CornerDownLeft,
  Flame,
  Hash,
  Library,
  Loader2,
  Radio,
  Search,
  Shapes,
  SlidersHorizontal,
  X,
  type LucideIcon,
} from "lucide-react";
import { Cover, StatusLabel } from "@/components/anime";
import { mediaDisplayTitle } from "@/lib/anilist/api";
import { browseAnime, seasonLabel, seasonOf } from "@/lib/anilist/browse";
import { useAllEntries, useCatalogue } from "@/lib/anilist/hooks";
import type { Media, MediaListEntry } from "@/lib/anilist/types";
import { useAuth } from "@/lib/auth-context";
import { useListedMap } from "@/lib/discover/hooks";
import { PAGES, pageRank } from "@/lib/search-pages";
import { suggestFilters, type SuggestionKind } from "@/lib/search-suggest";
import { cn } from "@/lib/utils";

const RECENT_KEY = "toki:recent-searches";
const MAX_RECENT = 5;
/** Shortcut keys in the platform's own words. */
const MOD_KEYS = /Mac|iPhone|iPad/.test(navigator.platform) ? ["⌘", "K"] : ["Ctrl", "K"];

function readRecent(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, MAX_RECENT) : [];
  } catch {
    return [];
  }
}

function saveRecent(list: string[]) {
  localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, MAX_RECENT)));
}

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = window.setTimeout(() => setV(value), ms);
    return () => window.clearTimeout(t);
  }, [value, ms]);
  return v;
}

function titleMatches(media: Pick<Media, "title" | "synonyms">, q: string): number {
  const titles = [media.title.english, media.title.romaji, media.title.userPreferred, media.title.native, ...(media.synonyms ?? [])];
  let best = 0;
  for (const t of titles) {
    const s = t?.toLowerCase();
    if (!s) continue;
    if (s.startsWith(q)) return 2;
    if (s.includes(q)) best = 1;
  }
  return best;
}

type Item =
  | { kind: "list"; media: Media; entry: MediaListEntry }
  | { kind: "anilist"; media: Media; entry?: MediaListEntry }
  | { kind: "recent"; text: string }
  | {
      kind: "goto";
      /** jump = empty-field shortcuts; filter = categories, seasons…; page = places in Toki. */
      section: "jump" | "filter" | "page";
      label: string;
      hint: string;
      icon: LucideIcon;
      description?: string;
      go: () => void;
    }
  | { kind: "all"; text: string };

const itemKey = (it: Item) =>
  it.kind === "list" || it.kind === "anilist"
    ? `${it.kind}:${it.media.id}`
    : it.kind === "goto"
      ? `${it.section}:${it.label}`
      : `${it.kind}:${it.text}`;

const SUGGESTION_ICON: Record<SuggestionKind, LucideIcon> = {
  genre: Shapes,
  theme: Hash,
  season: CalendarDays,
  year: CalendarRange,
  format: Clapperboard,
  status: Radio,
  combo: SlidersHorizontal,
};

export function QuickSearch({ compact }: { compact?: boolean }) {
  const { token } = useAuth();
  const navigate = useNavigate();
  const { all } = useAllEntries();
  const listed = useListedMap();
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [recent, setRecent] = useState(readRecent);
  const [statusNote, setStatusNote] = useState("");

  const query = q.trim();
  const lower = query.toLowerCase();
  const debounced = useDebounced(query, 250);

  // Ctrl/⌘+K focuses the field from anywhere.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const k = (e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k";
      if (!k) return;
      e.preventDefault();
      inputRef.current?.focus();
      inputRef.current?.select();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Outside-click fallback for browsers (e.g. Safari/WebKitGTK) where blur relatedTarget can be null.
  useEffect(() => {
    if (!open) return;
    function onPointerDown(e: PointerEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node | null)) {
        setOpen(false);
      }
    }
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  const local = useMemo(() => {
    if (!lower) return [];
    return all
      .map((e) => ({ e, rank: titleMatches(e.media, lower) }))
      .filter((x) => x.rank > 0)
      .sort((a, b) => b.rank - a.rank || (b.e.updatedAt ?? 0) - (a.e.updatedAt ?? 0))
      .slice(0, 4)
      .map((x) => x.e);
  }, [all, lower]);

  const remote = useQuery({
    queryKey: ["anilist", "quick-search", debounced],
    queryFn: () => browseAnime(token, { q: debounced, sort: "relevance" }, 1, 8),
    enabled: open && debounced.length >= 2,
    staleTime: 5 * 60_000,
    placeholderData: keepPreviousData,
    retry: false,
  });
  // Older results stay up while the next query loads, but never for a cleared field.
  const remoteMedia = useMemo(
    () => (debounced.length >= 2 && query ? (remote.data?.media ?? []) : []),
    [debounced, query, remote.data?.media],
  );

  // Somewhere to go before you've typed anything.
  const jumps = useMemo((): Item[] => {
    const now = seasonOf();
    return [
      {
        kind: "goto",
        section: "jump",
        label: "Trending now",
        hint: "Browse",
        icon: Flame,
        go: () => void navigate({ to: "/search", search: { sort: "trending" } }),
      },
      {
        kind: "goto",
        section: "jump",
        label: `${seasonLabel(now.season, now.year)} season`,
        hint: "Browse",
        icon: CalendarDays,
        go: () =>
          void navigate({ to: "/search", search: { season: now.season, yearFrom: now.year, yearTo: now.year, sort: "popularity" } }),
      },
      {
        kind: "goto",
        section: "jump",
        label: "What you're watching",
        hint: "Library",
        icon: Library,
        go: () => void navigate({ to: "/library", search: { status: "CURRENT" } }),
      },
    ];
  }, [navigate]);

  // Categories, seasons, years, formats… → Browse with those filters.
  const catalogue = useCatalogue();
  const suggestions = useMemo(() => suggestFilters(query, catalogue.data), [query, catalogue.data]);
  const filtersFirst = suggestions[0]?.strong ?? false;
  const filters = useMemo(
    (): Item[] =>
      suggestions.map((sug) => ({
        kind: "goto",
        section: "filter",
        label: sug.label,
        hint: sug.detail,
        icon: SUGGESTION_ICON[sug.kind],
        description: sug.description,
        go: () => void navigate({ to: "/search", search: sug.filters }),
      })),
    [suggestions, navigate],
  );

  // Places in Toki: library tabs, settings sections, profiles…
  const pages = useMemo((): Item[] => {
    if (lower.length < 2) return [];
    return PAGES.map((p) => ({ p, rank: pageRank(p, lower) }))
      .filter((x) => x.rank > 0)
      .sort((a, b) => b.rank - a.rank)
      .slice(0, 3)
      .map(({ p }) => ({
        kind: "goto",
        section: "page",
        label: p.label,
        hint: p.hint,
        icon: p.icon,
        go: () => p.go(navigate),
      }));
  }, [lower, navigate]);

  const items: Item[] = useMemo(() => {
    if (!query) return [...recent.map((text): Item => ({ kind: "recent", text })), ...jumps];
    const onList = new Set(local.map((e) => e.media.id));
    const onYourList = local.map((entry): Item => ({ kind: "list", media: entry.media, entry }));
    // "isekai" or "fall 2024" means the category; a title fragment means the show.
    return [
      ...(filtersFirst ? [...filters, ...onYourList] : [...onYourList, ...filters]),
      ...pages,
      ...remoteMedia
        .filter((m) => !onList.has(m.id))
        .slice(0, 6)
        .map((m): Item => ({ kind: "anilist", media: m, entry: listed.get(m.id) })),
      { kind: "all", text: query },
    ];
  }, [query, recent, jumps, local, filters, filtersFirst, pages, remoteMedia, listed]);

  useEffect(() => setActive(0), [query]);
  const activeIndex = Math.min(active, items.length - 1);

  function remember(text: string) {
    const t = text.trim();
    if (!t) return;
    const next = [t, ...recent.filter((r) => r.toLowerCase() !== t.toLowerCase())].slice(0, MAX_RECENT);
    setRecent(next);
    saveRecent(next);
  }

  function close() {
    setOpen(false);
    setStatusNote("");
    inputRef.current?.blur();
  }

  function clearRecent() {
    setRecent([]);
    saveRecent([]);
    setStatusNote("Recent searches cleared.");
    inputRef.current?.focus();
  }

  function choose(item: Item | undefined) {
    if (!item) {
      if (query) choose({ kind: "all", text: query });
      return;
    }
    switch (item.kind) {
      case "recent":
        setQ(item.text);
        setOpen(true);
        inputRef.current?.focus();
        return;
      case "goto":
        if (item.section !== "jump") remember(query);
        item.go();
        break;
      case "all":
        remember(item.text);
        void navigate({ to: "/search", search: { q: item.text } });
        break;
      default:
        remember(query);
        void navigate({ to: "/media/$id", params: { id: String(item.media.id) } });
    }
    setQ("");
    close();
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setOpen(true);
      if (!items.length) return;
      const step = e.key === "ArrowDown" ? 1 : -1;
      setActive((i) => (Math.min(i, items.length - 1) + step + items.length) % items.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(open ? items[activeIndex] : undefined);
    } else if (e.key === "Escape") {
      e.preventDefault();
      if (q) setQ("");
      else close();
    }
  }

  const showPanel = open && items.length > 0;
  const optionId = (i: number) => `${listId}-opt-${i}`;
  const searching = remote.isFetching && debounced.length >= 2;
  const firstRemote = items.findIndex((it) => it.kind === "anilist");
  const showRecentBar = !query && recent.length > 0;
  const recentHeadingId = `${listId}-group-recent`;

  const showSearchingNotice = Boolean(query && firstRemote < 0 && searching);
  const showErrorNotice = Boolean(query && firstRemote < 0 && !searching && remote.isError);
  const liveMessage =
    showPanel && showSearchingNotice
      ? "Searching AniList…"
      : showPanel && showErrorNotice
        ? "Couldn't reach AniList — showing your list only."
        : statusNote;

  // Group contiguous items by section so role="listbox" owns only role="group" and role="option".
  type ItemGroup =
    | { groupId: string; label: string; externalLabelId?: string; entries: { item: Item; index: number }[] }
    | { groupId: null; entries: { item: Item; index: number }[] };

  const groups = useMemo((): ItemGroup[] => {
    const out: ItemGroup[] = [];
    for (let index = 0; index < items.length; index++) {
      const item = items[index];
      let meta: { groupId: string; label: string; externalLabelId?: string } | null = null;
      if (item.kind === "recent") meta = { groupId: "recent", label: "Recent", externalLabelId: recentHeadingId };
      else if (item.kind === "goto" && item.section === "jump") meta = { groupId: "jump", label: "Jump to" };
      else if (item.kind === "list") meta = { groupId: "list", label: "On your list" };
      else if (item.kind === "goto" && item.section === "filter") meta = { groupId: "filter", label: "Categories & filters" };
      else if (item.kind === "goto" && item.section === "page") meta = { groupId: "page", label: "Go to" };
      else if (item.kind === "anilist") meta = { groupId: "anilist", label: "From AniList" };

      const prev = out[out.length - 1];
      if (!meta) {
        if (prev && prev.groupId === null) prev.entries.push({ item, index });
        else out.push({ groupId: null, entries: [{ item, index }] });
      } else if (prev && prev.groupId === meta.groupId) {
        prev.entries.push({ item, index });
      } else {
        out.push({ ...meta, entries: [{ item, index }] });
      }
    }
    return out;
  }, [items, recentHeadingId]);

  const attached = showPanel && !compact;

  return (
    // Widens while focused, so the open palette has room; the toolbar column keeps it centred.
    <div
      ref={containerRef}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setOpen(false);
          setStatusNote("");
        }
      }}
      className={cn(
        "relative mx-auto w-full min-w-0 transition-[max-width] duration-200 ease-[var(--ease-fluid)]",
        compact ? "" : "max-w-[26rem] focus-within:max-w-[36rem]",
      )}
    >
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {liveMessage}
      </div>
      <label className="relative block">
        <span className="sr-only">Search anime</span>
        <Search
          className={cn(
            "pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 transition-colors",
            open ? "text-text-secondary" : "text-text-muted",
          )}
          aria-hidden
        />
        <input
          ref={inputRef}
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setStatusNote("");
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKeyDown}
          placeholder="Search anime"
          role="combobox"
          aria-expanded={showPanel}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={showPanel ? optionId(activeIndex) : undefined}
          spellCheck={false}
          autoComplete="off"
          className={cn(
            "h-9 w-full border border-border-control bg-surface pl-9 text-[13px] pointer-coarse:h-11 text-text transition-[background-color,border-color,border-radius] duration-150 placeholder:text-text-muted",
            "hover:bg-surface-hover focus:bg-surface",
            attached ? "rounded-t-lg rounded-b-none border-border-control" : "rounded-lg focus:border-text-muted",
            compact ? "pr-9" : "pr-20",
          )}
        />
        <span className="absolute right-2 top-1/2 flex -translate-y-1/2 items-center gap-1">
          {searching ? <Loader2 className="size-3.5 animate-spin text-text-muted" aria-hidden /> : null}
          {q ? (
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setQ("");
                setStatusNote("");
                inputRef.current?.focus();
              }}
              className="flex size-6 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-surface-active hover:text-text pointer-coarse:size-9"
              aria-label="Clear search"
            >
              <X className="size-3.5" aria-hidden />
            </button>
          ) : compact ? null : (
            <span className="flex items-center gap-0.5" aria-hidden>
              {MOD_KEYS.map((k) => (
                <Key key={k}>{k}</Key>
              ))}
            </span>
          )}
        </span>
      </label>

      {showPanel ? (
        <div
          onMouseDown={(e) => {
            if (!(e.target instanceof Element && e.target.closest("button"))) {
              e.preventDefault();
            }
          }}
          className={cn(
            "z-50 overflow-hidden border border-border bg-surface shadow-2xl shadow-black/50",
            // Phone: a full-screen overlay between the toolbar and the tab bar
            // (mobile-native-ui site-to-mobile.md: beats an inline dropdown on phones).
            compact
              ? "toki-step-in fixed inset-x-0 bottom-[calc(env(safe-area-inset-bottom)+3.5rem)] top-[calc(env(safe-area-inset-top)+3rem)] flex flex-col border-x-0 shadow-none"
              : "absolute inset-x-0 top-full -mt-px rounded-b-lg border-t-border/60 border-x-text-muted/30 border-b-text-muted/30",
          )}
        >
          {showRecentBar ? (
            <div className="flex items-center justify-between border-b border-border/60 px-4 py-2">
              <span id={recentHeadingId} className="toki-section-title">
                Recent
              </span>
              <button
                type="button"
                onClick={clearRecent}
                onKeyDown={(e) => {
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setOpen(false);
                    inputRef.current?.focus();
                  }
                }}
                aria-label="Clear recent searches"
                className="rounded px-1.5 py-0.5 text-[11px] font-medium text-text-secondary transition-colors hover:bg-surface-hover hover:text-text"
              >
                Clear
              </button>
            </div>
          ) : null}
          <div
            id={listId}
            role="listbox"
            aria-label="Search results"
            className={cn("overflow-y-auto overscroll-contain p-1.5", compact ? "min-h-0 flex-1" : "max-h-[min(32rem,70vh)]")}
          >
            {groups.map((group) => {
              if (group.groupId === null) {
                return group.entries.map(({ item, index }) => (
                  <Option
                    key={itemKey(item)}
                    id={optionId(index)}
                    item={item}
                    query={query}
                    active={index === activeIndex}
                    onHover={() => setActive(index)}
                    onChoose={() => choose(item)}
                  />
                ));
              }
              const headingId = group.externalLabelId ?? `${listId}-group-${group.groupId}`;
              return (
                <div key={group.groupId} role="group" aria-labelledby={headingId}>
                  {group.externalLabelId ? null : <SectionLabel id={headingId}>{group.label}</SectionLabel>}
                  {group.entries.map(({ item, index }) => (
                    <Option
                      key={itemKey(item)}
                      id={optionId(index)}
                      item={item}
                      query={query}
                      active={index === activeIndex}
                      onHover={() => setActive(index)}
                      onChoose={() => choose(item)}
                    />
                  ))}
                </div>
              );
            })}
          </div>
          {showSearchingNotice ? (
            <div aria-hidden="true" className="flex items-center gap-2 border-t border-border/60 px-4 py-2.5 text-xs text-text-secondary">
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
              Searching AniList…
            </div>
          ) : null}
          {showErrorNotice ? (
            <div aria-hidden="true" className="border-t border-border/60 px-4 py-2.5 text-xs text-text-secondary">
              Couldn't reach AniList — showing your list only.
            </div>
          ) : null}
          {compact ? null : (
            <div className="flex items-center gap-4 border-t border-border bg-bg/40 px-3 py-2 text-[11px] text-text-muted">
              <span className="flex items-center gap-1.5">
                <Key>↑</Key>
                <Key>↓</Key>
                move
              </span>
              <span className="flex items-center gap-1.5">
                <Key>
                  <CornerDownLeft className="size-2.5" aria-hidden />
                </Key>
                open
              </span>
              <span className="flex items-center gap-1.5">
                <Key>Esc</Key>
                close
              </span>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

/** A keycap: quiet, slightly raised. */
function Key({ children }: { children: ReactNode }) {
  return (
    <kbd className="inline-flex h-5 min-w-5 items-center justify-center rounded border border-border-control bg-surface-active px-1 font-sans text-[10px] font-medium text-text-secondary shadow-[inset_0_-1px_0_rgb(0_0_0/0.35)]">
      {children}
    </kbd>
  );
}

function SectionLabel({ id, children }: { id: string; children: ReactNode }) {
  return (
    <div id={id} className="flex items-center justify-between px-2.5 pb-1 pt-2.5" role="presentation">
      <span className="toki-section-title">{children}</span>
    </div>
  );
}

/** The part of the title you typed, picked out in the accent. */
function Highlight({ text, query }: { text: string; query: string }) {
  const i = query ? text.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (i < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, i)}
      <mark className="bg-transparent font-semibold text-accent">{text.slice(i, i + query.length)}</mark>
      {text.slice(i + query.length)}
    </>
  );
}

function Option({
  id,
  item,
  query,
  active,
  onHover,
  onChoose,
}: {
  id: string;
  item: Item;
  query: string;
  active: boolean;
  onHover: () => void;
  onChoose: () => void;
}) {
  const base = cn(
    "relative flex w-full cursor-default items-center gap-3 rounded-md px-2.5 text-left transition-colors duration-100",
    active ? "bg-surface-active" : "hover:bg-surface-hover",
  );
  const props = { id, role: "option", "aria-selected": active, onMouseMove: onHover, onClick: onChoose } as const;
  const enter = active ? (
    <CornerDownLeft className="size-3.5 shrink-0 text-text-muted pointer-coarse:hidden" aria-hidden />
  ) : null;

  if (item.kind === "recent" || item.kind === "goto" || item.kind === "all") {
    const Icon = item.kind === "recent" ? Clock : item.kind === "goto" ? item.icon : Search;
    const twoLine = item.kind === "goto" && Boolean(item.description);
    return (
      <div {...props} className={cn(base, twoLine ? "py-1.5 text-[13px]" : "h-9 text-[13px]")}>
        <span
          className={cn(
            "flex shrink-0 items-center justify-center rounded-md",
            twoLine ? "size-8" : "size-6",
            item.kind === "recent" ? "text-text-muted" : "bg-accent/10 text-accent",
          )}
        >
          <Icon className={twoLine ? "size-4" : "size-3.5"} aria-hidden />
        </span>
        {item.kind === "recent" ? (
          <span className="min-w-0 flex-1 truncate text-text-secondary">{item.text}</span>
        ) : item.kind === "goto" ? (
          <>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-text">
                {item.section === "jump" ? item.label : <Highlight text={item.label} query={query} />}
              </span>
              {item.description ? (
                <span className={cn("mt-0.5 block truncate text-xs", active ? "text-text-secondary" : "text-text-muted")}>
                  {item.description}
                </span>
              ) : null}
            </span>
            <span
              className={cn(
                "shrink-0 text-[11px]",
                active ? "text-text-secondary" : "text-text-muted",
                item.section !== "jump" && "rounded-md border border-border px-1.5 py-0.5",
              )}
            >
              {item.hint}
            </span>
          </>
        ) : (
          <>
            <span className="min-w-0 flex-1 truncate text-text">
              See all results for <span className="font-semibold">“{item.text}”</span>
            </span>
            <ArrowRight className="size-3.5 shrink-0 text-text-muted" aria-hidden />
          </>
        )}
        {item.kind === "all" ? null : enter}
      </div>
    );
  }

  const m = item.media;
  const meta = [
    m.format?.replace(/_/g, " "),
    m.season && m.seasonYear ? seasonLabel(m.season, m.seasonYear) : m.seasonYear,
    m.episodes ? `${m.episodes} eps` : null,
  ].filter(Boolean);
  const e = item.entry;

  return (
    <div {...props} className={cn(base, "py-1.5")}>
      <Cover entry={{ media: m }} size="medium" className="h-14 w-10 shrink-0 rounded-md" />
      <div className="min-w-0 flex-1">
        <div className="truncate text-[13px] font-medium text-text">
          <Highlight text={mediaDisplayTitle(m)} query={query} />
        </div>
        <div className={cn("mt-0.5 truncate text-xs", active ? "text-text-secondary" : "text-text-muted")}>
          {meta.join(" · ") || "Anime"}
        </div>
      </div>
      {e ? (
        <span className="shrink-0 rounded-md bg-bg/60 px-2 py-1 text-[11px]">
          {item.kind === "list" && (e.status === "CURRENT" || e.status === "REPEATING") ? (
            <span className="tabular-nums text-text-secondary">
              Ep {e.progress}
              {m.episodes ? ` / ${m.episodes}` : ""}
            </span>
          ) : (
            <StatusLabel status={e.status} />
          )}
        </span>
      ) : null}
      {enter}
    </div>
  );
}
