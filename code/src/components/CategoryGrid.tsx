/**
 * "Browse by category" tiles on Browse: genres and hand-picked themes, each
 * backed by the banner of a popular show in it. Resting the pointer on a tile
 * opens a panel saying what the category is, how it fits you, and its most
 * popular shows. Pure: click → onPick.
 */
import { useMemo, useRef } from "react";
import { Info, Sparkles } from "lucide-react";
import { FloatingPreview, useHoverAnchor, type HoverPanelProps } from "@/components/AnimeHoverCard";
import { Cover } from "@/components/anime";
import { Img } from "@/components/Img";
import { mediaDisplayTitle } from "@/lib/anilist/api";
import { GENRE_TILES, THEME_TILES, type CategoryArt, type CategoryTile } from "@/lib/anilist/browse";
import { CATEGORY_BLURBS } from "@/lib/anilist/categories";
import { formatScore, userScore10 } from "@/lib/anilist/derive";
import { useAllEntries, useCatalogue, useCategoryArt } from "@/lib/anilist/hooks";
import { useDiscover } from "@/lib/discover/hooks";
import { TOUCH_QUERY, useMediaQuery } from "@/lib/media-query";

export function CategoryGrid({ onPick }: { onPick: (tile: CategoryTile) => void }) {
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
  const isTouch = useMediaQuery(TOUCH_QUERY);
  return (
    <section className="space-y-3" aria-label={title}>
      <h2 className="toki-section-title">{title}</h2>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-2 @2xl:grid-cols-[repeat(auto-fill,minmax(180px,1fr))] @2xl:gap-3">
        {tiles.map((t) => (
          <Tile
            key={`${t.kind}:${t.name}`}
            tile={t}
            art={art.data?.[`${t.kind}:${t.name}`]}
            isTouch={isTouch}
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
  isTouch,
  onPick,
}: {
  tile: CategoryTile;
  art?: CategoryArt;
  isTouch: boolean;
  onPick: (tile: CategoryTile) => void;
}) {
  const { anchor, open, toggle, trigger, panelProps } = useHoverAnchor();
  const wrapRef = useRef<HTMLDivElement>(null);
  const infoBtnRef = useRef<HTMLButtonElement>(null);
  const blurb = CATEGORY_BLURBS[tile.name];

  return (
    <div ref={wrapRef} className="relative">
      <button
        type="button"
        onClick={() => onPick(tile)}
        {...trigger}
        className="group relative h-20 w-full overflow-hidden rounded-lg @2xl:h-24 bg-surface-active text-left ring-1 ring-border transition-shadow hover:ring-accent/60"
        style={art?.color ? { backgroundColor: art.color } : undefined}
      >
        {art?.image ? (
          <Img
            src={art.image}
            loading="lazy"
            className="absolute inset-0 h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
          />
        ) : null}
        <span className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/45 to-black/10" aria-hidden />
        <span className="absolute inset-x-3 bottom-2.5 text-[15px] font-semibold leading-tight text-white drop-shadow">
          {tile.label}
        </span>
        {/* Concise fallback only while closed; when open, aria-describedby links to CategoryPanel. */}
        {!open && blurb ? <span className="sr-only">. {blurb}</span> : null}
      </button>
      {isTouch ? (
        <button
          ref={infoBtnRef}
          type="button"
          aria-label={`Preview ${tile.label}`}
          aria-expanded={open}
          aria-controls={open ? panelProps.id : undefined}
          onClick={() => toggle(wrapRef.current, infoBtnRef.current)}
          className="toki-hit absolute right-1.5 top-1.5 z-10 flex size-7 items-center justify-center rounded-full bg-bg/75 text-text-secondary ring-1 ring-border backdrop-blur-xs transition-colors active:bg-surface-active"
        >
          <Info className="size-3.5" aria-hidden />
        </button>
      ) : null}
      {anchor ? <CategoryPanel tile={tile} art={art} anchor={anchor} panelProps={panelProps} /> : null}
    </div>
  );
}

// ─── Hover panel ────────────────────────────────────────────────────────────

const PANEL_WIDTH = 300;

function CategoryPanel({
  tile,
  art,
  anchor,
  panelProps,
}: {
  tile: CategoryTile;
  art?: CategoryArt;
  anchor: DOMRect;
  panelProps: HoverPanelProps;
}) {
  const blurb = CATEGORY_BLURBS[tile.name];
  // AniList's own tag text, only when Toki has no blurb of its own.
  const catalogue = useCatalogue();
  const description =
    blurb ?? catalogue.data?.tags.find((t) => t.name === tile.name)?.description ?? null;
  const personal = usePersonalLine(tile);

  return (
    <FloatingPreview anchor={anchor} width={PANEL_WIDTH} panelProps={panelProps}>
      <div className="relative h-20 bg-surface-active" style={art?.color ? { backgroundColor: art.color } : undefined}>
        {art?.image ? <Img src={art.image} className="h-full w-full object-cover" /> : null}
        <div className="absolute inset-0 bg-gradient-to-t from-surface via-surface/50 to-transparent" />
        <div className="absolute inset-x-3.5 bottom-2">
          <div className="text-[10px] font-semibold uppercase tracking-wide text-text-secondary">
            {tile.kind === "genre" ? "Genre" : "Theme"}
          </div>
          <div className="text-[17px] font-semibold leading-tight tracking-tight text-text">{tile.label}</div>
        </div>
      </div>

      <div className="space-y-3 p-3.5 pt-2.5">
        {description ? <p className="text-[13px] leading-relaxed text-text-secondary">{description}</p> : null}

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
                  <Cover entry={{ media: m }} size="medium" className="aspect-[2/3] w-full rounded" />
                  <div className="line-clamp-2 text-[11px] leading-tight text-text-secondary">{mediaDisplayTitle(m)}</div>
                </div>
              ))}
            </div>
          </div>
        ) : null}

        <p className="text-[11px] text-text-muted">
          Select to browse {tile.label.toLowerCase()} anime · Esc to dismiss
        </p>
      </div>
    </FloatingPreview>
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
    const seen = all.filter((e) => e.status !== "PLANNING" && e.media.genres?.includes(tile.name));
    if (!seen.length) return null;
    const scores = seen.map(userScore10).filter((s): s is number => s != null);
    // One or two scores aren't a taste — only quote an average once there are a few.
    const avg = scores.length >= 3 ? formatScore(Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10) / 10) : null;
    return `${seen.length} on your list${avg ? ` · you rate it ${avg} on average` : ""}`;
  }, [all, profile, tile]);
}
