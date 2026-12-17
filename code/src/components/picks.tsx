/**
 * Discovery presentation: For you + Outside your usual cards, taste profile.
 * Pure-ish — list writes go through the shared optimistic save mutation.
 */

import { Link } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { useAnimeHoverCard } from "@/components/AnimeHoverCard";
import { animeTarget } from "@/components/AnimeMenu";
import { Cover, StatusLabel } from "@/components/anime";
import { PlanWatchButtons } from "@/components/PlanWatchButtons";
import { mediaDisplayTitle } from "@/lib/anilist/api";
import { useSaveListEntry } from "@/lib/anilist/hooks";
import type { MediaListEntry, MediaListStatus } from "@/lib/anilist/types";
import { mediaStatusLabel } from "@/lib/discover/discord";
import type { TagWeight } from "@/lib/discover/engine";
import { reasonText } from "@/lib/discover/explore";
import { useListedMap } from "@/lib/discover/hooks";
import type { ExplorePick, Pick, PickMedia } from "@/lib/discover/store";
import { cn } from "@/lib/utils";

function metaLine(m: PickMedia): string {
  return [
    m.season && m.seasonYear
      ? `${m.season.charAt(0)}${m.season.slice(1).toLowerCase()} ${m.seasonYear}`
      : m.seasonYear,
    m.format?.replace(/_/g, " "),
    m.episodes ? `${m.episodes} eps` : null,
    m.averageScore ? `★ ${(m.averageScore / 10).toFixed(1)}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Shared card shell: cover, status, title, meta, a chip row, a footer line, and list actions. */
function DiscoverCard({
  media,
  listed,
  isNew,
  chips,
  footer,
}: {
  media: PickMedia;
  listed?: MediaListEntry;
  isNew?: boolean;
  chips: ReactNode;
  footer: ReactNode;
}) {
  const title = mediaDisplayTitle(media);
  const save = useSaveListEntry();
  const [error, setError] = useState<string | null>(null);
  const airing = media.status === "RELEASING";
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
    <article
      {...animeTarget(media)}
      className="flex h-full gap-3.5 rounded-lg border border-border bg-surface p-3 transition-colors hover:bg-surface-hover"
    >
      <Link
        to="/media/$id"
        params={{ id: String(media.id) }}
        className="shrink-0"
        tabIndex={-1}
        aria-hidden
        {...hover.trigger}
      >
        <Cover entry={{ media }} className="h-[120px] w-20 rounded-md" />
      </Link>
      {hover.card}

      <div className="flex min-w-0 flex-1 flex-col gap-2">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wide pointer-coarse:text-[11px]">
            <span
              className={cn(
                "rounded px-1.5 py-0.5",
                airing ? "bg-accent/15 text-accent" : "bg-info/15 text-info",
              )}
            >
              {mediaStatusLabel(media.status)}
            </span>
            {isNew ? (
              <span className="rounded bg-accent px-1.5 py-0.5 text-accent-fg">
                New
              </span>
            ) : null}
          </div>
          <Link
            to="/media/$id"
            params={{ id: String(media.id) }}
            className="line-clamp-2 text-sm font-semibold leading-snug text-text transition-colors hover:text-accent"
          >
            {title}
          </Link>
          <div className="truncate text-[11px] tabular-nums text-text-muted">
            {metaLine(media)}
          </div>
        </div>

        <div className="flex flex-wrap gap-1">{chips}</div>

        <div className="mt-auto flex flex-wrap items-center justify-between gap-2">
          <span className="min-w-0 text-[11px] text-text-muted">{footer}</span>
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
        </div>
        {error ? (
          <p className="text-[11px] text-error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </article>
  );
}

function Chip({
  children,
  tone = "muted",
}: {
  children: ReactNode;
  tone?: "muted" | "novel";
}) {
  return (
    <span
      className={cn(
        "rounded px-1.5 py-0.5 text-[11px]",
        tone === "novel"
          ? "bg-info/15 text-info"
          : "bg-surface-active text-text-secondary",
      )}
    >
      {children}
    </span>
  );
}

/** For you: matches your taste — shows which of your tags it shares, and (with the taste model) which show it's like. */
export function PickCard({
  pick,
  listed,
  isNew,
}: {
  pick: Pick;
  listed?: MediaListEntry;
  isNew?: boolean;
}) {
  // The taste model's closest show, titled per your title-language preference.
  const listedMap = useListedMap();
  const becauseEntry = pick.because
    ? listedMap.get(pick.because.mediaId)
    : undefined;
  const because = becauseEntry
    ? mediaDisplayTitle(becauseEntry.media)
    : pick.because?.title;
  return (
    <DiscoverCard
      media={pick.media}
      listed={listed}
      isNew={isNew}
      chips={pick.matchedTags.slice(0, 4).map((t) => <Chip key={t}>{t}</Chip>)}
      footer={
        because ? (
          <span
            className="line-clamp-1"
            title={`Tag match ${pick.score.toFixed(1)} · closest show on your list`}
          >
            Because you watched{" "}
            <span className="font-semibold text-text">{because}</span>
          </span>
        ) : (
          <span
            className="tabular-nums"
            title="How strongly this matches your taste profile"
          >
            Match{" "}
            <span className="font-semibold text-text">
              {pick.score.toFixed(1)}
            </span>
          </span>
        )
      }
    />
  );
}

/** Outside your usual: well-regarded, but in genres you rarely watch. */
export function ExploreCard({
  pick,
  listed,
}: {
  pick: ExplorePick;
  listed?: MediaListEntry;
}) {
  return (
    <DiscoverCard
      media={pick.media}
      listed={listed}
      chips={pick.reason.genres.map((g) => (
        <Chip key={g} tone="novel">
          {g}
        </Chip>
      ))}
      footer={<span className="line-clamp-1">{reasonText(pick.reason)}</span>}
    />
  );
}

/** The taste profile as weight bars (strongest tag = full width). */
export function TasteProfile({ tags }: { tags: TagWeight[] }) {
  const max = tags[0]?.weight ?? 1;
  if (!tags.length) {
    return (
      <p className="text-sm text-text-muted">
        No taste profile yet — run a scan to build it from your list.
      </p>
    );
  }
  return (
    <ol className="grid gap-x-8 gap-y-2.5 @3xl:grid-cols-2 @5xl:grid-cols-3">
      {tags.map((t, i) => (
        <li key={t.tagName} className="space-y-1">
          <div className="flex items-baseline justify-between gap-2 text-[13px]">
            <span
              className={cn(
                "truncate",
                i < 3 ? "font-semibold text-text" : "text-text-secondary",
              )}
            >
              {t.tagName}
            </span>
            <span
              className="shrink-0 text-[11px] tabular-nums text-text-muted"
              title={`${t.count} titles · weight ${t.weight}`}
            >
              {t.count}× · {t.weight.toFixed(1)}
            </span>
          </div>
          <div className="h-1 overflow-hidden rounded-full bg-border">
            <div
              className="h-full rounded-full bg-accent"
              style={{ width: `${Math.max(6, (t.weight / max) * 100)}%` }}
            />
          </div>
        </li>
      ))}
    </ol>
  );
}
