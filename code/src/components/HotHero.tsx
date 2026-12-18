/**
 * Home's full-height hero: the most-trending shows airing right now (AniList
 * TRENDING_DESC among RELEASING), filtered by your formats. One show at a time,
 * crossfading — the artwork is the page's colour (design.md §6, §37).
 *
 * Art: AniList banners are ~1900×400 strips, too low-res to fill a tall hero,
 * so wide panels get the banner as a dimmed backdrop plus the crisp high-res
 * key art as a poster; phones get the portrait key art full-bleed.
 *
 * Move with the arrows / thumbnails / ←→ (desktop) or a horizontal swipe /
 * dots (touch). No autoplay (design.md §29: no constant animation).
 */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type TouchEvent } from "react";
import { Link } from "@tanstack/react-router";
import { ArrowRight, ChevronLeft, ChevronRight, Flame, Play, Plus, Star } from "lucide-react";
import { animeTarget } from "@/components/AnimeMenu";
import { StatusLabel } from "@/components/anime";
import {
  CROSSFADE_MS,
  mountedSlideIndices,
  resolveHeroLayout,
  type BackdropVariant,
} from "@/components/hot-hero-model";
import { Img } from "@/components/Img";
import { mediaDisplayTitle } from "@/lib/anilist/api";
import { seasonLabel } from "@/lib/anilist/browse";
import { useDeleteListEntry, useHotAiring, useSaveListEntry } from "@/lib/anilist/hooks";
import type { Media, MediaListEntry, MediaListStatus } from "@/lib/anilist/types";
import { cleanDescription } from "@/lib/discover/embedder";
import { useListedMap } from "@/lib/discover/hooks";
import { TOUCH_QUERY, useMediaQuery } from "@/lib/media-query";
import { formatAllowed, usePrefs } from "@/lib/prefs";
import { formatTimeUntil } from "@/lib/time";
import { toast } from "@/lib/toast";
import { cn, statusLabel } from "@/lib/utils";

const MAX_SLIDES = 8;
const SWIPE_PX = 50;

/** The visible panel: window minus toolbar (desktop) or toolbar + tab bar + insets (phone). */
const HERO_HEIGHT =
  "h-[calc(100svh-3.5rem)] max-h-[920px] min-h-[460px] max-sm:h-[calc(100svh-6.5rem-env(safe-area-inset-top)-env(safe-area-inset-bottom))] max-sm:max-h-none";

const keyArt = (m: Media) => m.coverImage.extraLarge ?? m.coverImage.large;

function readRootFontSizePx() {
  return parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
}

export function HotHero() {
  const { data, isLoading } = useHotAiring();
  const prefs = usePrefs();
  const listed = useListedMap();
  const shows = (data ?? []).filter((m) => formatAllowed(m.format, prefs)).slice(0, MAX_SLIDES);
  const [picked, setPicked] = useState(0);
  const [outgoing, setOutgoing] = useState<number | null>(null);
  const outgoingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  const [containerMetrics, setContainerMetrics] = useState<{ width: number; rootFontSize: number } | null>(null);
  const index = Math.min(picked, Math.max(0, shows.length - 1));
  const touch = useRef<{ x: number; y: number } | null>(null);
  const hasShows = shows.length > 0;

  useEffect(() => {
    return () => {
      if (outgoingTimer.current !== null) clearTimeout(outgoingTimer.current);
    };
  }, []);

  useLayoutEffect(() => {
    if (!hasShows) return;
    const el = sectionRef.current;
    if (!el) return;

    const update = (width: number) => {
      const rootFontSize = readRootFontSizePx();
      setContainerMetrics((prev) =>
        prev && prev.width === width && prev.rootFontSize === rootFontSize ? prev : { width, rootFontSize },
      );
    };

    update(el.getBoundingClientRect().width);

    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      update(entry ? entry.contentRect.width : el.getBoundingClientRect().width);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [hasShows]);

  const go = (i: number) => {
    if (shows.length <= 1) return;
    const next = ((i % shows.length) + shows.length) % shows.length;
    if (next === index) return;
    setOutgoing(index);
    setPicked(next);
    if (outgoingTimer.current !== null) clearTimeout(outgoingTimer.current);
    outgoingTimer.current = setTimeout(() => {
      outgoingTimer.current = null;
      setOutgoing(null);
    }, CROSSFADE_MS);
  };

  function onKeyDown(e: KeyboardEvent) {
    if (e.key === "ArrowRight") go(index + 1);
    else if (e.key === "ArrowLeft") go(index - 1);
    else return;
    e.preventDefault();
  }
  // A horizontal swipe changes show; vertical movement is left to page scroll.
  function onTouchStart(e: TouchEvent) {
    const t = e.touches[0];
    touch.current = t ? { x: t.clientX, y: t.clientY } : null;
  }
  function onTouchEnd(e: TouchEvent) {
    const start = touch.current;
    const t = e.changedTouches[0];
    touch.current = null;
    if (!start || !t) return;
    const dx = t.clientX - start.x;
    if (Math.abs(dx) > SWIPE_PX && Math.abs(dx) > Math.abs(t.clientY - start.y) * 1.5) go(index + (dx < 0 ? 1 : -1));
  }

  if (isLoading && !shows.length) {
    return <div className={cn(HERO_HEIGHT, "animate-pulse bg-surface/40")} aria-hidden />;
  }
  if (!shows.length) return null;
  const show = shows[index];
  const layout = resolveHeroLayout(containerMetrics?.width ?? null, containerMetrics?.rootFontSize ?? 16);
  const mountedIndices = mountedSlideIndices(shows.length, index, outgoing);

  return (
    <section
      ref={sectionRef}
      className={cn("relative isolate overflow-hidden", HERO_HEIGHT)}
      aria-roledescription="carousel"
      aria-label="Hot right now"
      onKeyDown={onKeyDown}
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
    >
      {/* Mount only the active, next, and outgoing crossfade slides to avoid fetching all 8 backdrops up front. */}
      {mountedIndices.map((i) => {
        const m = shows[i];
        return <Backdrop key={m.id} media={m} active={i === index} variant={layout.backdrop} />;
      })}
      {/* §6: artwork → dark gradient → text. The bottom fade hands off into the page. */}
      <div className="absolute inset-0 -z-10 bg-gradient-to-t from-bg via-bg/50 to-transparent" />
      <div className="absolute inset-0 -z-10 hidden bg-gradient-to-r from-bg/95 via-bg/60 to-transparent @3xl:block" />
      <div className="absolute inset-x-0 top-0 -z-10 h-24 bg-gradient-to-b from-bg/60 to-transparent" />

      <div className="mx-auto flex h-full w-full max-w-[1440px] flex-col justify-end px-6 pb-6 @5xl:px-8 @5xl:pb-8">
        <div className="grid items-end gap-8 @4xl:grid-cols-[minmax(0,1fr)_auto]">
          <Details key={show.id} media={show} rank={index + 1} entry={listed.get(show.id)} />
          {layout.showPoster ? <Poster key={`poster-${show.id}`} media={show} /> : null}
        </div>

        <Picker shows={shows} index={index} onPick={go} />
      </div>
    </section>
  );
}

function Backdrop({ media: m, active, variant }: { media: Media; active: boolean; variant: BackdropVariant }) {
  const art = keyArt(m);
  return (
    <div
      aria-hidden
      className={cn("absolute inset-0 -z-20 transition-opacity duration-700 ease-out", active ? "opacity-100" : "opacity-0")}
    >
      {m.coverImage.color ? <div className="absolute inset-0 opacity-30" style={{ backgroundColor: m.coverImage.color }} /> : null}
      {/* Narrow (phones): portrait key art, full-bleed. */}
      {variant === "portrait" && art ? (
        <Img src={art} fade={false} className="absolute inset-0 h-full w-full object-cover object-top" />
      ) : null}
      {/* Wide: the banner (or blurred key art) as a dimmed backdrop; the poster carries the detail. */}
      {variant === "wide" ? (
        m.bannerImage ? (
          <Img src={m.bannerImage} fade={false} className="absolute inset-0 h-full w-full object-cover object-[center_30%] opacity-80" />
        ) : art ? (
          <Img src={art} fade={false} className="absolute inset-0 h-full w-full scale-110 object-cover opacity-50 blur-2xl" />
        ) : null
      ) : null}
    </div>
  );
}

function Poster({ media: m }: { media: Media }) {
  const art = keyArt(m);
  if (!art) return null;
  return (
    <Link
      to="/media/$id"
      params={{ id: String(m.id) }}
      tabIndex={-1}
      aria-hidden
      className="toki-step-in block overflow-hidden rounded-xl shadow-2xl shadow-black/60 ring-1 ring-white/10"
    >
      <Img src={art} className="aspect-[2/3] h-[min(52svh,460px)] w-auto object-cover" />
    </Link>
  );
}

function Details({ media: m, rank, entry }: { media: Media; rank: number; entry?: MediaListEntry }) {
  const title = mediaDisplayTitle(m);
  const next = m.nextAiringEpisode;
  const synopsis = cleanDescription(m.description);
  const meta = [
    m.season && m.seasonYear ? seasonLabel(m.season, m.seasonYear) : null,
    m.format?.replace(/_/g, " "),
    m.episodes ? `${m.episodes} episodes` : null,
    m.studios?.nodes[0]?.name,
  ].filter(Boolean);

  return (
    <div {...animeTarget(m)} className="toki-step-in flex min-w-0 max-w-3xl flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex items-center gap-1 rounded bg-accent px-2 py-0.5 text-xs font-bold tabular-nums text-accent-fg">
          <Flame className="size-3.5" aria-hidden />#{rank}
        </span>
        <span className="toki-section-title text-text-secondary">Trending now</span>
        {next?.episode != null && next.timeUntilAiring != null ? (
          <span className="rounded bg-bg/70 px-2 py-0.5 text-xs font-medium tabular-nums text-text-secondary ring-1 ring-white/10">
            Ep {next.episode} in {formatTimeUntil(next.timeUntilAiring)}
          </span>
        ) : null}
      </div>

      <Link
        to="/media/$id"
        params={{ id: String(m.id) }}
        className="line-clamp-3 text-[34px] font-bold leading-[1.05] tracking-tight text-text drop-shadow-lg transition-colors hover:text-accent @3xl:text-[44px] @6xl:text-[56px]"
      >
        {title}
      </Link>

      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-sm text-text-secondary">
        {m.averageScore ? (
          <span className="inline-flex items-center gap-1 font-semibold tabular-nums text-text">
            <Star className="size-4 fill-accent text-accent" aria-hidden />
            {(m.averageScore / 10).toFixed(1)}
          </span>
        ) : null}
        {meta.length ? <span>{meta.join(" · ")}</span> : null}
      </div>

      {m.genres?.length ? (
        <div className="flex flex-wrap gap-1.5">
          {m.genres.slice(0, 4).map((g) => (
            <span key={g} className="rounded-md bg-bg/60 px-2 py-0.5 text-xs text-text-secondary ring-1 ring-white/10">
              {g}
            </span>
          ))}
        </div>
      ) : null}

      {synopsis ? (
        <p className="line-clamp-3 max-w-2xl text-[15px] leading-relaxed text-text-secondary max-sm:line-clamp-2">{synopsis}</p>
      ) : null}

      <HeroActions media={m} entry={entry} title={title} />
    </div>
  );
}

function HeroActions({ media, entry, title }: { media: Media; entry?: MediaListEntry; title: string }) {
  const save = useSaveListEntry();
  const del = useDeleteListEntry();

  async function add(status: MediaListStatus) {
    try {
      const created = await save.mutateAsync({ mediaId: media.id, status });
      toast(`Added ${title} to ${statusLabel(status)}.`, {
        action: { label: "Undo", run: () => void del.mutateAsync(created.id) },
      });
    } catch (e) {
      toast(e instanceof Error && e.message ? `Couldn't update your list: ${e.message}` : "Couldn't update your list.", {
        tone: "error",
      });
    }
  }

  const btn =
    "inline-flex h-11 items-center gap-2 rounded-md px-5 text-sm font-semibold transition-[opacity,background-color,transform] duration-150 active:scale-[0.98] disabled:opacity-50";
  const details = (
    <Link
      to="/media/$id"
      params={{ id: String(media.id) }}
      className="toki-hit inline-flex items-center gap-1 text-sm font-medium text-text-secondary transition-colors hover:text-text"
    >
      Details
      <ArrowRight className="size-4" aria-hidden />
    </Link>
  );

  if (entry) {
    return (
      <div className="flex flex-wrap items-center gap-3 pt-1">
        <Link to="/media/$id" params={{ id: String(media.id) }} className={cn(btn, "bg-accent text-accent-fg hover:opacity-90")}>
          <Play className="size-4 fill-current" aria-hidden />
          {entry.status === "CURRENT" || entry.status === "REPEATING" ? `Continue · Ep ${entry.progress + 1}` : "Open"}
        </Link>
        <span className="rounded-md bg-bg/70 px-3 py-2 text-[13px] ring-1 ring-white/10">
          <StatusLabel status={entry.status} />
        </span>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-3 pt-1">
      <button type="button" disabled={save.isPending} onClick={() => void add("CURRENT")} className={cn(btn, "bg-accent text-accent-fg hover:opacity-90")}>
        <Play className="size-4 fill-current" aria-hidden />
        Start watching
      </button>
      <button
        type="button"
        disabled={save.isPending}
        onClick={() => void add("PLANNING")}
        className={cn(btn, "border border-white/15 bg-bg/60 font-medium text-text hover:bg-surface-hover")}
      >
        <Plus className="size-4" aria-hidden />
        Plan to Watch
      </button>
      <span className="max-sm:hidden">{details}</span>
    </div>
  );
}

/** Desktop: arrows + key-art thumbnails. Touch: dots (and swipe). */
function Picker({ shows, index, onPick }: { shows: Media[]; index: number; onPick: (i: number) => void }) {
  const isTouch = useMediaQuery(TOUCH_QUERY);
  return (
    <div className="mt-6 flex items-center justify-between gap-4">
      {isTouch ? (
        <div className="flex items-center gap-1" role="tablist" aria-label="Trending shows">
          {shows.map((m, i) => (
            <button
              key={m.id}
              type="button"
              role="tab"
              aria-selected={i === index}
              aria-label={`${i + 1}: ${mediaDisplayTitle(m)}`}
              onClick={() => onPick(i)}
              className="flex h-8 items-center px-0.5"
            >
              <span className={cn("block h-1.5 rounded-full transition-[width,background-color] duration-200", i === index ? "w-6 bg-accent" : "w-1.5 bg-white/30")} />
            </button>
          ))}
        </div>
      ) : (
        <div className="flex items-center gap-1.5" role="tablist" aria-label="Trending shows">
          {shows.map((m, i) => (
            <button
              key={m.id}
              type="button"
              role="tab"
              aria-selected={i === index}
              aria-label={`${i + 1}: ${mediaDisplayTitle(m)}`}
              onClick={() => onPick(i)}
              className={cn(
                "relative overflow-hidden rounded-md ring-2 transition-[opacity,box-shadow,transform] duration-200",
                i === index ? "opacity-100 ring-accent" : "opacity-50 ring-transparent hover:opacity-90",
              )}
            >
              <Img src={m.coverImage.medium ?? m.coverImage.large} loading="lazy" className="h-14 w-10 object-cover" />
            </button>
          ))}
        </div>
      )}

      <div className="flex items-center gap-2">
        <span className="text-xs tabular-nums text-text-secondary" aria-live="polite">
          {index + 1} / {shows.length}
        </span>
        <HeroArrow dir={-1} onClick={() => onPick(index - 1)} />
        <HeroArrow dir={1} onClick={() => onPick(index + 1)} />
      </div>
    </div>
  );
}

function HeroArrow({ dir, onClick }: { dir: 1 | -1; onClick: () => void }) {
  const Icon = dir < 0 ? ChevronLeft : ChevronRight;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={dir < 0 ? "Previous show" : "Next show"}
      className="flex size-9 items-center justify-center rounded-full border border-white/15 bg-bg/60 text-text transition-colors hover:bg-surface-hover pointer-coarse:hidden"
    >
      <Icon className="size-4" aria-hidden />
    </button>
  );
}
