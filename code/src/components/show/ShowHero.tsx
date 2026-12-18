/**
 * The top of a show page when nothing is playing: banner art as the backdrop,
 * crisp key art as the poster, then title → facts → genres → synopsis →
 * actions (design.md §6: artwork → gradient → text). `actions` is the play row.
 */

import { CalendarClock, Star } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Img } from "@/components/Img";
import { mediaDisplayTitle } from "@/lib/anilist/api";
import { seasonLabel } from "@/lib/anilist/browse";
import type { Media } from "@/lib/anilist/types";
import { cleanDescription } from "@/lib/discover/embedder";
import { formatTimeUntil } from "@/lib/time";
import { cn } from "@/lib/utils";

export const MEDIA_STATUS: Record<string, string> = {
  RELEASING: "Airing",
  FINISHED: "Finished",
  NOT_YET_RELEASED: "Upcoming",
  CANCELLED: "Cancelled",
  HIATUS: "On hiatus",
};

const SOURCE: Record<string, string> = {
  ORIGINAL: "Original",
  MANGA: "Manga",
  LIGHT_NOVEL: "Light novel",
  WEB_NOVEL: "Web novel",
  VISUAL_NOVEL: "Visual novel",
  VIDEO_GAME: "Video game",
  NOVEL: "Novel",
  WEB_MANGA: "Web manga",
  GAME: "Game",
  MULTIMEDIA_PROJECT: "Multimedia",
  OTHER: "Other",
};
export const sourceLabel = (s?: string | null) =>
  s ? (SOURCE[s] ?? s.replace(/_/g, " ").toLowerCase()) : null;

export function ShowHero({
  media: m,
  actions,
}: {
  media: Media;
  actions: ReactNode;
}) {
  const title = mediaDisplayTitle(m);
  const altTitle = [m.title.romaji, m.title.native].find(
    (t) => t && t !== title,
  );
  const art = m.coverImage.extraLarge ?? m.coverImage.large;
  const synopsis = cleanDescription(m.description);
  const [expanded, setExpanded] = useState(false);
  const next = m.nextAiringEpisode;
  const facts = [
    m.format?.replace(/_/g, " "),
    m.episodes ? `${m.episodes} episodes` : null,
    m.duration ? `${m.duration} min` : null,
    m.season && m.seasonYear
      ? seasonLabel(m.season, m.seasonYear)
      : m.seasonYear,
    m.studios?.nodes[0]?.name,
  ].filter(Boolean);

  return (
    <section className="relative isolate overflow-hidden" aria-label={title}>
      {/* Backdrop: banner (or blurred key art), dimmed; the poster carries the detail. */}
      {m.coverImage.color ? (
        <div
          className="absolute inset-0 -z-20 opacity-25"
          style={{ backgroundColor: m.coverImage.color }}
        />
      ) : null}
      {art ? (
        <Img
          src={art}
          className="absolute inset-0 -z-20 h-full w-full object-cover object-top opacity-80 @3xl:hidden"
        />
      ) : null}
      {m.bannerImage ? (
        <Img
          src={m.bannerImage}
          className="absolute inset-0 -z-20 hidden h-full w-full object-cover object-[center_30%] opacity-70 @3xl:block"
        />
      ) : art ? (
        <Img
          src={art}
          className="absolute inset-0 -z-20 hidden h-full w-full scale-110 object-cover opacity-50 blur-2xl @3xl:block"
        />
      ) : null}
      <div className="absolute inset-0 -z-10 bg-gradient-to-t from-bg via-bg/70 to-bg/20" />
      <div className="absolute inset-0 -z-10 bg-gradient-to-r from-bg/90 via-bg/50 to-transparent" />

      <div className="mx-auto flex w-full max-w-[1440px] gap-8 px-6 pb-8 pt-40 @3xl:pt-10 @5xl:px-8 @5xl:pt-14">
        {art ? (
          <div className="hidden w-[200px] shrink-0 self-end overflow-hidden rounded-xl shadow-2xl shadow-black/60 ring-1 ring-white/10 @3xl:block @5xl:w-[230px]">
            <Img src={art} className="aspect-[2/3] w-full object-cover" />
          </div>
        ) : null}

        <div className="flex min-w-0 flex-1 flex-col justify-end gap-3">
          <div className="flex flex-wrap items-center gap-2">
            {m.status ? (
              <span
                className={cn(
                  "rounded px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide",
                  m.status === "RELEASING"
                    ? "bg-accent text-accent-fg"
                    : "bg-bg/70 text-text-secondary ring-1 ring-white/10",
                )}
              >
                {MEDIA_STATUS[m.status] ?? m.status}
              </span>
            ) : null}
            {next?.episode != null && next.timeUntilAiring != null ? (
              <span className="inline-flex items-center gap-1.5 rounded bg-bg/70 px-2 py-0.5 text-xs font-medium tabular-nums text-text-secondary ring-1 ring-white/10">
                <CalendarClock className="size-3.5 text-accent" aria-hidden />
                Ep {next.episode} in {formatTimeUntil(next.timeUntilAiring)}
              </span>
            ) : null}
          </div>

          <div className="space-y-1">
            <h1 className="line-clamp-3 text-[30px] font-bold leading-[1.08] tracking-tight text-text drop-shadow-lg @3xl:text-[40px] @6xl:text-[48px]">
              {title}
            </h1>
            {altTitle ? (
              <p className="truncate text-sm text-text-secondary">{altTitle}</p>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-text-secondary">
            {m.averageScore ? (
              <span className="inline-flex items-center gap-1 font-semibold tabular-nums text-text">
                <Star className="size-4 fill-accent text-accent" aria-hidden />
                {(m.averageScore / 10).toFixed(1)}
              </span>
            ) : null}
            {facts.length ? <span>{facts.join(" · ")}</span> : null}
          </div>

          {m.genres?.length ? (
            <div className="flex flex-wrap gap-1.5">
              {m.genres.map((g) => (
                <span
                  key={g}
                  className="rounded-md bg-bg/60 px-2 py-0.5 text-xs text-text-secondary ring-1 ring-white/10"
                >
                  {g}
                </span>
              ))}
            </div>
          ) : null}

          {synopsis ? (
            <div className="max-w-3xl">
              <p
                className={cn(
                  "text-[15px] leading-relaxed text-text-secondary",
                  !expanded && "line-clamp-3",
                )}
              >
                {synopsis}
              </p>
              {synopsis.length > 280 ? (
                <button
                  type="button"
                  onClick={() => setExpanded((v) => !v)}
                  className="toki-hit mt-1 text-[13px] font-medium text-text transition-colors hover:text-accent"
                >
                  {expanded ? "Show less" : "Read more"}
                </button>
              ) : null}
            </div>
          ) : null}

          <div className="pt-1">{actions}</div>
        </div>
      </div>
    </section>
  );
}
