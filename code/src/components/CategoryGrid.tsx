/**
 * "Browse by category" tiles on Browse: genres and hand-picked themes, each
 * backed by the banner of a popular show in it. Resting the pointer on a tile
 * opens a panel saying what the category is, how it fits you, and its most
 * popular shows. Pure: click → onPick.
 */

import { Sparkles } from "lucide-react";
import { useLayoutEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { placeBeside, useHoverAnchor } from "@/components/AnimeHoverCard";
import { Cover } from "@/components/anime";
import { Img } from "@/components/Img";
import { mediaDisplayTitle } from "@/lib/anilist/api";
import {
  type CategoryArt,
  type CategoryTile,
  GENRE_TILES,
  THEME_TILES,
} from "@/lib/anilist/browse";
import { CATEGORY_BLURBS } from "@/lib/anilist/categories";
import { formatScore, userScore10 } from "@/lib/anilist/derive";
import {
  useAllEntries,
  useCatalogue,
  useCategoryArt,
} from "@/lib/anilist/hooks";
import { useDiscover } from "@/lib/discover/hooks";

export function CategoryGrid({
  onPick,
}: {
  onPick: (tile: CategoryTile) => void;
}) {
  return (
    <div className="space-y-6">
      <TileSection title="Genres" tiles={GENRE_TILES} onPick={onPick} />
      <TileSection title="Themes" tiles={THEME_TILES} onPick={onPick} />
    </div>
  );
}

function TileSection({
  title,
  tiles,
  onPick,
}: {
  title: string;
  tiles: CategoryTile[];
  onPick: (tile: CategoryTile) => void;
}) {
  const art = useCategoryArt();
  return (
    <section className="space-y-3" aria-label={title}>
      <h2 className="toki-section-title">{title}</h2>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-2 @2xl:grid-cols-[repeat(auto-fill,minmax(180px,1fr))] @2xl:gap-3">
        {tiles.map((t) => (
          <Tile
            key={`${t.kind}:${t.name}`}
            tile={t}
            art={art.data?.[`${t.kind}:${t.name}`]}
            onPick={onPick}
          />
        ))}
      </div>
    </section>
  );
}

function Tile({
  tile,
  art,
  onPick,
}: {
  tile: CategoryTile;
  art?: CategoryArt;
  onPick: (tile: CategoryTile) => void;
}) {
  const { anchor, trigger } = useHoverAnchor();
  const blurb = CATEGORY_BLURBS[tile.name];
  return (
    <>
      <button
        type="button"
        onClick={() => onPick(tile)}
        {...trigger}
        className="group relative h-20 overflow-hidden rounded-lg @2xl:h-24 bg-surface-active text-left ring-1 ring-border transition-shadow hover:ring-accent/60"
        style={art?.color ? { backgroundColor: art.color } : undefined}
      >
        {art?.image ? (
          <Img
            src={art.image}
            loading="lazy"
            className="absolute inset-0 h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
          />
        ) : null}
        <span
          className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/45 to-black/10"
          aria-hidden
        />
        <span className="absolute inset-x-3 bottom-2.5 text-[15px] font-semibold leading-tight text-white drop-shadow">
          {tile.label}
        </span>
        {/* The panel is mouse-only; screen readers get the description here. */}
        {blurb ? <span className="sr-only">. {blurb}</span> : null}
      </button>
      {anchor
        ? createPortal(
            <CategoryPanel tile={tile} art={art} anchor={anchor} />,
            document.body,
          )
        : null}
    </>
  );
}

// ─── Hover panel ────────────────────────────────────────────────────────────

const PANEL_WIDTH = 300;

function CategoryPanel({
  tile,
  art,
  anchor,
}: {
  tile: CategoryTile;
  art?: CategoryArt;
  anchor: DOMRect;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const blurb = CATEGORY_BLURBS[tile.name];
  // AniList's own tag text, only when Toki has no blurb of its own.
  const catalogue = useCatalogue();
  const description =
    blurb ??
    catalogue.data?.tags.find((t) => t.name === tile.name)?.description ??
    null;
  const personal = usePersonalLine(tile);

  useLayoutEffect(() => {
    if (ref.current) placeBeside(ref.current, anchor, PANEL_WIDTH);
  });

  return (
    <div
      ref={ref}
      aria-hidden
      className="toki-step-in pointer-events-none fixed z-50 overflow-hidden rounded-lg border border-border bg-surface shadow-2xl shadow-black/50"
      style={{ width: PANEL_WIDTH, visibility: "hidden", left: 0, top: 0 }}
    >
      <div
        className="relative h-20 bg-surface-active"
        style={art?.color ? { backgroundColor: art.color } : undefined}
      >
        {art?.image ? (
          <Img src={art.image} className="h-full w-full object-cover" />
        ) : null}
        <div className="absolute inset-0 bg-gradient-to-t from-surface via-surface/50 to-transparent" />
        <div className="absolute inset-x-3.5 bottom-2">
          <div className="text-[10px] font-semibold uppercase tracking-wide text-text-secondary">
            {tile.kind === "genre" ? "Genre" : "Theme"}
          </div>
          <div className="text-[17px] font-semibold leading-tight tracking-tight text-text">
            {tile.label}
          </div>
        </div>
      </div>

      <div className="space-y-3 p-3.5 pt-2.5">
        {description ? (
          <p className="text-[13px] leading-relaxed text-text-secondary">
            {description}
          </p>
        ) : null}

        {personal ? (
          <p className="flex items-center gap-1.5 text-xs font-medium text-accent">
            <Sparkles className="size-3.5 shrink-0" aria-hidden />
            {personal}
          </p>
        ) : null}

        {art?.top.length ? (
          <div className="space-y-1.5">
            <div className="toki-section-title">Popular</div>
            <div className="grid grid-cols-4 gap-2">
              {art.top.map((m) => (
                <div key={m.id} className="min-w-0 space-y-1">
                  <Cover
                    entry={{ media: m }}
                    size="medium"
                    className="aspect-[2/3] w-full rounded"
                  />
                  <div className="line-clamp-2 text-[11px] leading-tight text-text-secondary">
                    {mediaDisplayTitle(m)}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        <p className="text-[11px] text-text-muted">
          Click to browse {tile.label.toLowerCase()} anime
        </p>
      </div>
    </div>
  );
}

/**
 * How the category fits you. Genres: from your list (titles you've watched or
 * are watching, and your average score). Themes: their rank in your For you
 * taste profile — list entries don't carry tags.
 */
function usePersonalLine(tile: CategoryTile): string | null {
  const { all } = useAllEntries();
  const profile = useDiscover().data?.profile;
  return useMemo(() => {
    if (tile.kind === "tag") {
      const rank = (profile ?? []).findIndex((t) => t.tagName === tile.name);
      return rank >= 0 ? `#${rank + 1} in your taste profile` : null;
    }
    const seen = all.filter(
      (e) => e.status !== "PLANNING" && e.media.genres?.includes(tile.name),
    );
    if (!seen.length) return null;
    const scores = seen.map(userScore10).filter((s): s is number => s != null);
    // One or two scores aren't a taste — only quote an average once there are a few.
    const avg =
      scores.length >= 3
        ? formatScore(
            Math.round(
              (scores.reduce((a, b) => a + b, 0) / scores.length) * 10,
            ) / 10,
          )
        : null;
    return `${seen.length} on your list${avg ? ` · you rate it ${avg} on average` : ""}`;
  }, [all, profile, tile]);
}
