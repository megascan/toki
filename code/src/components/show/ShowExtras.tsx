/**
 * The rest of a show page: cast, related shows, recommendations, the details
 * card and the streaming-source card. Presentation only.
 */

import { Link } from "@tanstack/react-router";
import { ExternalLink } from "lucide-react";
import type { ReactNode } from "react";
import { useAnimeHoverCard } from "@/components/AnimeHoverCard";
import { animeTarget } from "@/components/AnimeMenu";
import { Cover, StatusLabel } from "@/components/anime";
import { Img } from "@/components/Img";
import { Shelf } from "@/components/Shelf";
import { MEDIA_STATUS, sourceLabel } from "@/components/show/ShowHero";
import { mediaDisplayTitle, sanitizeAniListUrl } from "@/lib/anilist/api";
import { seasonLabel } from "@/lib/anilist/browse";
import type {
  CharacterEdge,
  FuzzyDate,
  Media,
  MediaListEntry,
  RelatedMedia,
} from "@/lib/anilist/types";
import { useListedMap } from "@/lib/discover/hooks";
import { cn } from "@/lib/utils";

// ─── Related + recommended ──────────────────────────────────────────────────

const RELATION: Record<string, { label: string; order: number }> = {
  PREQUEL: { label: "Prequel", order: 0 },
  SEQUEL: { label: "Sequel", order: 1 },
  PARENT: { label: "Main story", order: 2 },
  SIDE_STORY: { label: "Side story", order: 3 },
  SPIN_OFF: { label: "Spin-off", order: 4 },
  ALTERNATIVE: { label: "Alternative", order: 5 },
  SUMMARY: { label: "Summary", order: 6 },
  COMPILATION: { label: "Compilation", order: 7 },
  CONTAINS: { label: "Contains", order: 8 },
  OTHER: { label: "Other", order: 9 },
};

function MiniCard({
  media,
  label,
  entry,
}: {
  media: RelatedMedia;
  label?: string;
  entry?: MediaListEntry;
}) {
  const title = mediaDisplayTitle(media);
  const hover = useAnimeHoverCard(media);
  const meta = [label, media.format?.replace(/_/g, " "), media.seasonYear]
    .filter(Boolean)
    .join(" · ");
  return (
    <article {...animeTarget(media)} className="group w-[140px] shrink-0">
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
        {media.averageScore ? (
          <span className="absolute right-1.5 top-1.5 rounded bg-bg/80 px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-text">
            ★ {(media.averageScore / 10).toFixed(1)}
          </span>
        ) : null}
      </Link>
      {hover.card}
      <Link
        to="/media/$id"
        params={{ id: String(media.id) }}
        className="toki-hit mt-2 line-clamp-2 text-[13px] font-semibold leading-snug text-text transition-colors hover:text-accent"
      >
        {title}
      </Link>
      <div className="mt-0.5 truncate text-xs text-text-muted">{meta}</div>
      {entry ? (
        <div className="mt-1 text-[11px]">
          <StatusLabel status={entry.status} />
        </div>
      ) : null}
    </article>
  );
}

export function RelatedShelf({ media }: { media: Media }) {
  const listed = useListedMap();
  const edges = (media.relations?.edges ?? [])
    .filter(
      (e) =>
        e.node &&
        e.node.type === "ANIME" &&
        e.node.format !== "MUSIC" &&
        e.relationType !== "CHARACTER",
    )
    .sort(
      (a, b) =>
        (RELATION[a.relationType ?? ""]?.order ?? 99) -
        (RELATION[b.relationType ?? ""]?.order ?? 99),
    )
    .slice(0, 16);
  if (!edges.length) return null;
  return (
    <Shelf
      title="Related"
      count={edges.length}
      subtitle="Seasons, sequels and side stories"
    >
      {edges.map((e) => (
        <MiniCard
          key={e.node!.id}
          media={e.node!}
          label={RELATION[e.relationType ?? ""]?.label}
          entry={listed.get(e.node!.id)}
        />
      ))}
    </Shelf>
  );
}

export function RecommendedShelf({ media }: { media: Media }) {
  const listed = useListedMap();
  const recs = (media.recommendations?.nodes ?? [])
    .filter((n) => n.mediaRecommendation && (n.rating ?? 0) > 0)
    .map((n) => n.mediaRecommendation!);
  if (!recs.length) return null;
  return (
    <Shelf
      title="If you like this"
      count={recs.length}
      subtitle="What AniList users recommend alongside it"
    >
      {recs.map((m) => (
        <MiniCard key={m.id} media={m} entry={listed.get(m.id)} />
      ))}
    </Shelf>
  );
}

// ─── Cast ───────────────────────────────────────────────────────────────────

const ROLE: Record<string, string> = {
  MAIN: "Main",
  SUPPORTING: "Supporting",
  BACKGROUND: "Background",
};

export function CastShelf({ media }: { media: Media }) {
  const edges = (media.characters?.edges ?? []).filter(
    (e): e is CharacterEdge & { node: NonNullable<CharacterEdge["node"]> } =>
      Boolean(e.node),
  );
  if (!edges.length) return null;
  return (
    <Shelf title="Characters & voice cast" count={edges.length}>
      {edges.map((e) => {
        const va = e.voiceActors?.[0];
        return (
          <article
            key={e.node.id}
            className="flex w-[300px] max-w-[85cqw] shrink-0 overflow-hidden rounded-lg border border-border bg-surface"
          >
            <Person
              image={e.node.image?.medium}
              name={e.node.name.userPreferred ?? e.node.name.full}
              sub={ROLE[e.role ?? ""] ?? ""}
            />
            {va ? (
              <Person
                image={va.image?.medium}
                name={va.name.userPreferred ?? va.name.full}
                sub="Japanese"
                align="end"
              />
            ) : null}
          </article>
        );
      })}
    </Shelf>
  );
}

function Person({
  image,
  name,
  sub,
  align = "start",
}: {
  image?: string | null;
  name: string | null;
  sub: string;
  align?: "start" | "end";
}) {
  return (
    <div
      className={cn(
        "flex min-w-0 flex-1 items-center gap-2.5 p-2",
        align === "end" && "flex-row-reverse text-right",
      )}
    >
      {image ? (
        <Img src={image} className="h-16 w-11 shrink-0 rounded object-cover" />
      ) : (
        <div className="h-16 w-11 shrink-0 rounded bg-surface-active" />
      )}
      <div className="min-w-0">
        <div className="line-clamp-2 text-xs font-medium leading-snug text-text">
          {name ?? "Unknown"}
        </div>
        <div className="mt-0.5 text-[11px] text-text-muted">{sub}</div>
      </div>
    </div>
  );
}

// ─── Details card ───────────────────────────────────────────────────────────

function fuzzy(d?: FuzzyDate | null): string | null {
  if (!d?.year) return null;
  if (!d.month) return String(d.year);
  return new Date(d.year, d.month - 1, d.day ?? 1).toLocaleDateString(
    undefined,
    {
      year: "numeric",
      month: "short",
      ...(d.day ? { day: "numeric" } : {}),
    },
  );
}

export function DetailsCard({ media: m }: { media: Media }) {
  const start = fuzzy(m.startDate);
  const end = fuzzy(m.endDate);
  const rows: [string, ReactNode][] = (
    [
      ["Format", m.format?.replace(/_/g, " ")],
      [
        "Episodes",
        m.episodes
          ? `${m.episodes}${m.duration ? ` × ${m.duration} min` : ""}`
          : null,
      ],
      ["Status", m.status ? (MEDIA_STATUS[m.status] ?? m.status) : null],
      [
        "Aired",
        start
          ? end && end !== start
            ? `${start} – ${end}`
            : m.status === "RELEASING"
              ? `${start} – now`
              : start
          : null,
      ],
      [
        "Season",
        m.season && m.seasonYear ? seasonLabel(m.season, m.seasonYear) : null,
      ],
      ["Studio", m.studios?.nodes.map((s) => s.name).join(", ") || null],
      ["Source", sourceLabel(m.source)],
      ["Country", m.countryOfOrigin],
      [
        "Popularity",
        m.popularity ? `${m.popularity.toLocaleString()} on lists` : null,
      ],
      ["Favourites", m.favourites ? m.favourites.toLocaleString() : null],
    ] as [string, ReactNode][]
  ).filter(([, v]) => v);
  const tags = (m.tags ?? [])
    .filter((t) => !t.isMediaSpoiler && (t.rank ?? 0) >= 60)
    .slice(0, 10);
  const siteUrl =
    sanitizeAniListUrl(m.siteUrl) ??
    (Number.isInteger(m.id) && m.id > 0
      ? `https://anilist.co/anime/${m.id}`
      : null);

  return (
    <section
      className="rounded-xl border border-border bg-surface p-4"
      aria-labelledby="details-title"
    >
      <h2 id="details-title" className="toki-section-title mb-3">
        Details
      </h2>
      <dl className="space-y-1.5 text-[13px]">
        {rows.map(([k, v]) => (
          <div key={k} className="grid grid-cols-[88px_minmax(0,1fr)] gap-3">
            <dt className="text-text-muted">{k}</dt>
            <dd className="text-text-secondary">{v}</dd>
          </div>
        ))}
      </dl>
      {tags.length ? (
        <div className="mt-4 flex flex-wrap gap-1.5">
          {tags.map((t) => (
            <Link
              key={t.name}
              to="/search"
              search={{ tags: [t.name] }}
              className="rounded-md bg-surface-active px-2 py-0.5 text-xs text-text-secondary transition-colors hover:bg-surface-hover hover:text-text pointer-coarse:py-1.5"
            >
              {t.name}
            </Link>
          ))}
        </div>
      ) : null}
      {siteUrl ? (
        <a
          href={siteUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="toki-hit mt-4 inline-flex items-center gap-1.5 text-[13px] font-medium text-accent hover:underline"
        >
          Open on AniList
          <ExternalLink className="size-3.5" aria-hidden />
        </a>
      ) : null}
    </section>
  );
}

// ─── Streaming source (ani-cli match) ───────────────────────────────────────

export function SourceCard({
  query,
  selectNth,
  open,
  onToggle,
  onQuery,
  onNth,
}: {
  query: string;
  selectNth: number;
  open: boolean;
  onToggle: () => void;
  onQuery: (q: string) => void;
  onNth: (n: number) => void;
}) {
  return (
    <section
      className="rounded-xl border border-border bg-surface p-4"
      aria-labelledby="source-title"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 id="source-title" className="toki-section-title">
          Streaming source
        </h2>
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          className="toki-hit text-[13px] font-medium text-accent hover:underline"
        >
          {open ? "Done" : "Change"}
        </button>
      </div>
      <p className="mt-2 truncate text-[13px] text-text-secondary">
        ani-cli · “{query.trim() || "not set"}”
        {selectNth > 1 ? ` · result ${selectNth}` : ""}
      </p>
      {open ? (
        <div className="mt-3 space-y-2">
          <div className="grid grid-cols-[minmax(0,1fr)_4.5rem] gap-2">
            <label className="space-y-1">
              <span className="toki-label">Search</span>
              <input
                value={query}
                onChange={(e) => onQuery(e.target.value)}
                className="toki-field h-9 py-0 pointer-coarse:h-11"
                spellCheck={false}
              />
            </label>
            <label className="space-y-1">
              <span className="toki-label">Result #</span>
              <input
                type="number"
                min={1}
                value={selectNth}
                onChange={(e) =>
                  onNth(Math.max(1, Number(e.target.value) || 1))
                }
                className="toki-field-sm h-9 w-full py-0 pointer-coarse:h-11"
              />
            </label>
          </div>
          <p className="text-xs leading-relaxed text-text-muted">
            Wrong show playing? Change the search or pick a later result, then
            play again — Toki remembers it for this show.
          </p>
        </div>
      ) : null}
    </section>
  );
}
