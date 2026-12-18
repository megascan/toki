/**
 * Hover card for anime artwork (design.md §30): rest the pointer on a cover and
 * a small panel shows what the show is — synopsis, studio, genres, airing,
 * and where it sits on your list. Mouse only; the page itself stays the
 * keyboard/touch path, so the card is purely supplementary (aria-hidden).
 *
 * Usage: `const hover = useAnimeHoverCard(media)`, spread `hover.trigger` on the
 * element to watch, render `hover.card` anywhere inside the component.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type PointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Cover, episodeText, StatusLabel } from "@/components/anime";
import { Img } from "@/components/Img";
import { fetchMediaPreviewById, mediaDisplayTitle } from "@/lib/anilist/api";
import { seasonLabel } from "@/lib/anilist/browse";
import { formatScore, userScore10 } from "@/lib/anilist/derive";
import type { Media } from "@/lib/anilist/types";
import { useAuth } from "@/lib/auth-context";
import { mediaStatusLabel } from "@/lib/discover/discord";
import { cleanDescription } from "@/lib/discover/embedder";
import { useListedMap } from "@/lib/discover/hooks";
import { formatTimeUntil } from "@/lib/time";
import { cn } from "@/lib/utils";

/** Anything with an id, title and cover; the rest is filled in from AniList when the card opens. */
export type HoverMedia = Pick<Media, "id" | "title" | "coverImage"> &
  Partial<Omit<Media, "id" | "title" | "coverImage">>;

const OPEN_DELAY = 450;
/** Moving from one card straight to the next opens it almost at once. */
const WARM_DELAY = 120;
const WARM_WINDOW = 600;
const CARD_WIDTH = 320;
const GAP = 10;
const MARGIN = 8;

let lastClosedAt = 0;

/**
 * Hover timing shared by every hover panel (anime, categories): opens after a
 * rest, faster when moving straight from one card to the next; mouse only;
 * scroll / resize / blur / pressing dismisses. Spread `trigger` on the element.
 */
export function useHoverAnchor() {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const timer = useRef<number | undefined>(undefined);

  const close = useCallback(() => {
    window.clearTimeout(timer.current);
    setAnchor((prev) => {
      if (prev) lastClosedAt = Date.now();
      return null;
    });
  }, []);

  const onPointerEnter = useCallback((e: PointerEvent<HTMLElement>) => {
    if (e.pointerType !== "mouse") return;
    const el = e.currentTarget;
    const delay =
      Date.now() - lastClosedAt < WARM_WINDOW ? WARM_DELAY : OPEN_DELAY;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      if (el.isConnected && el.matches(":hover"))
        setAnchor(el.getBoundingClientRect());
    }, delay);
  }, []);

  // Anything that moves the anchor (scroll, resize) or acts on it dismisses the card.
  useEffect(() => {
    if (!anchor) return;
    window.addEventListener("scroll", close, { capture: true, passive: true });
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("scroll", close, { capture: true });
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
    };
  }, [anchor, close]);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  return {
    anchor,
    trigger: { onPointerEnter, onPointerLeave: close, onPointerDown: close },
  };
}

export function useAnimeHoverCard(media: HoverMedia) {
  const { anchor, trigger } = useHoverAnchor();
  return {
    trigger,
    card: anchor
      ? createPortal(
          <AnimeHoverPanel media={media} anchor={anchor} />,
          document.body,
        )
      : null,
  };
}

/** Place a fixed panel beside `anchor` (right, else left), top-aligned and kept on screen. */
export function placeBeside(el: HTMLElement, anchor: DOMRect, width: number) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const h = el.offsetHeight;
  let left = anchor.right + GAP;
  if (left + width > vw - MARGIN) left = anchor.left - GAP - width;
  if (left < MARGIN)
    left = Math.min(vw - width - MARGIN, Math.max(MARGIN, anchor.left));
  const top = Math.min(
    Math.max(MARGIN, anchor.top),
    Math.max(MARGIN, vh - h - MARGIN),
  );
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
  el.style.visibility = "visible";
}

/** True when `media` already carries every extra field the hover panel renders. */
export function hasCompletePreview(media: HoverMedia): boolean {
  return (
    media.description !== undefined &&
    media.studios !== undefined &&
    media.bannerImage !== undefined &&
    media.genres !== undefined
  );
}

function AnimeHoverPanel({
  media: base,
  anchor,
}: {
  media: HoverMedia;
  anchor: DOMRect;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const { token } = useAuth();
  const queryClient = useQueryClient();
  const cachedDetail = queryClient.getQueryData<Media>([
    "anilist",
    "media",
    base.id,
  ]);
  const needsPreview = !cachedDetail && !hasCompletePreview(base);
  const preview = useQuery({
    queryKey: ["anilist", "media-preview", base.id],
    queryFn: () => fetchMediaPreviewById(token, base.id),
    enabled: needsPreview,
    staleTime: 10 * 60_000,
    gcTime: 15 * 60_000,
    retry: false,
  });
  const m: HoverMedia = cachedDetail ?? preview.data ?? base;
  const entry = useListedMap().get(base.id);

  useLayoutEffect(() => {
    if (ref.current) placeBeside(ref.current, anchor, CARD_WIDTH);
  });

  const title = mediaDisplayTitle(m);
  const altTitle = [m.title.romaji, m.title.native].find(
    (t) => t && t !== title,
  );
  const studio = m.studios?.nodes[0]?.name;
  const synopsis = cleanDescription(m.description);
  const next = m.nextAiringEpisode;
  const score = entry ? userScore10(entry) : null;
  const meta = [
    m.format?.replace(/_/g, " "),
    m.season && m.seasonYear
      ? seasonLabel(m.season, m.seasonYear)
      : m.seasonYear,
    m.episodes ? `${m.episodes} eps` : null,
    m.duration ? `${m.duration} min` : null,
  ].filter(Boolean);

  return (
    <div
      ref={ref}
      aria-hidden
      className="toki-step-in pointer-events-none fixed z-50 overflow-hidden rounded-lg border border-border bg-surface shadow-2xl shadow-black/50"
      style={{ width: CARD_WIDTH, visibility: "hidden", left: 0, top: 0 }}
    >
      {m.bannerImage ? (
        <div className="relative h-20 bg-surface-active">
          <Img src={m.bannerImage} className="h-full w-full object-cover" />
          <div className="absolute inset-0 bg-gradient-to-t from-surface to-transparent" />
        </div>
      ) : null}

      <div
        className={cn("space-y-2.5 p-3.5", m.bannerImage && "-mt-8 relative")}
      >
        <div className="flex gap-3">
          <Cover
            entry={{ media: m }}
            size="medium"
            className="h-[72px] w-12 shrink-0 rounded-md ring-1 ring-border"
          />
          <div className="min-w-0 flex-1 space-y-1 self-end">
            <div className="line-clamp-2 text-sm font-semibold leading-snug text-text">
              {title}
            </div>
            {altTitle ? (
              <div className="truncate text-[11px] text-text-muted">
                {altTitle}
              </div>
            ) : null}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] tabular-nums text-text-secondary">
          {m.status ? (
            <span
              className={cn(
                "rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide",
                m.status === "RELEASING"
                  ? "bg-accent/15 text-accent"
                  : "bg-info/15 text-info",
              )}
            >
              {mediaStatusLabel(m.status)}
            </span>
          ) : null}
          {m.averageScore ? (
            <span>
              <span className="text-accent">★</span>{" "}
              {(m.averageScore / 10).toFixed(1)}
            </span>
          ) : null}
          {next?.episode && next.timeUntilAiring != null ? (
            <span>
              Ep {next.episode} in {formatTimeUntil(next.timeUntilAiring)}
            </span>
          ) : null}
        </div>

        {meta.length || studio ? (
          <div className="space-y-0.5 text-[11px] tabular-nums text-text-muted">
            {meta.length ? (
              <div className="truncate">{meta.join(" · ")}</div>
            ) : null}
            {studio ? (
              <div className="truncate text-text-secondary">{studio}</div>
            ) : null}
          </div>
        ) : null}

        {synopsis ? (
          <p className="line-clamp-4 text-xs leading-relaxed text-text-secondary">
            {synopsis}
          </p>
        ) : preview.isLoading ? (
          <div className="space-y-1.5" aria-hidden>
            <div className="h-2.5 w-full animate-pulse rounded bg-surface-active" />
            <div className="h-2.5 w-11/12 animate-pulse rounded bg-surface-active" />
            <div className="h-2.5 w-3/5 animate-pulse rounded bg-surface-active" />
          </div>
        ) : null}

        {m.genres?.length ? (
          <div className="flex flex-wrap gap-1">
            {m.genres.slice(0, 4).map((g) => (
              <span
                key={g}
                className="rounded bg-surface-active px-1.5 py-0.5 text-[11px] text-text-secondary"
              >
                {g}
              </span>
            ))}
          </div>
        ) : null}

        {entry ? (
          <div className="flex items-center justify-between gap-2 border-t border-border pt-2.5 text-[11px]">
            <StatusLabel status={entry.status} />
            <span className="flex items-center gap-2 tabular-nums text-text-muted">
              {entry.progress > 0 ? <span>{episodeText(entry)}</span> : null}
              {score != null ? (
                <span className="text-text-secondary">
                  <span className="text-accent">★</span> {formatScore(score)}
                </span>
              ) : null}
            </span>
          </div>
        ) : null}
      </div>
    </div>
  );
}
