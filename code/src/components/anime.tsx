/**
 * Shared anime presentation pieces (design.md §10–12). Pure: props in, events out.
 */
import type { AnchorHTMLAttributes, ReactNode } from "react";
import { animeTarget } from "@/components/AnimeMenu";
import { Link } from "@tanstack/react-router";
import {
  Bookmark,
  CheckCircle2,
  Pause,
  Play,
  RotateCcw,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import { useAnimeHoverCard } from "@/components/AnimeHoverCard";
import { MarkWatchedButton, canMarkNext } from "@/components/MarkWatched";
import { Img } from "@/components/Img";
import { mediaDisplayTitle } from "@/lib/anilist/api";
import {
  formatScore,
  isInProgress,
  newEpisodes,
  progressRatio,
  userScore10,
} from "@/lib/anilist/derive";
import type { CoverImage, MediaListEntry, MediaListStatus } from "@/lib/anilist/types";
import { cn, statusLabel } from "@/lib/utils";

// ─── Progress (§11) ─────────────────────────────────────────────────────────

export function ProgressBar({
  ratio,
  label,
  className,
}: {
  ratio: number;
  label: string;
  className?: string;
}) {
  const pct = Math.round(Math.min(1, Math.max(0, ratio)) * 100);
  return (
    <div
      className={cn("h-1 overflow-hidden rounded-full bg-border", className)}
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct}
      aria-label={label}
    >
      <div className="h-full rounded-full bg-accent transition-[width] duration-200" style={{ width: `${pct}%` }} />
    </div>
  );
}

/** "Episode 7 / 12" (or "Episode 7" when the total is unknown). */
export function episodeText(entry: MediaListEntry): string {
  const total = entry.media.episodes;
  return total != null ? `Episode ${entry.progress} / ${total}` : `Episode ${entry.progress}`;
}

// ─── Status (§12): glyph + text, colour only as a supplement ────────────────

export const LIST_STATUSES: { status: MediaListStatus; icon: LucideIcon }[] = [
  { status: "CURRENT", icon: Play },
  { status: "PLANNING", icon: Bookmark },
  { status: "COMPLETED", icon: CheckCircle2 },
  { status: "PAUSED", icon: Pause },
  { status: "DROPPED", icon: XCircle },
  { status: "REPEATING", icon: RotateCcw },
];

const STATUS_GLYPH: Record<MediaListStatus, string> = {
  CURRENT: "●",
  COMPLETED: "✓",
  PLANNING: "○",
  PAUSED: "Ⅱ",
  DROPPED: "×",
  REPEATING: "↻",
};

const STATUS_TONE: Partial<Record<MediaListStatus, string>> = {
  CURRENT: "text-accent",
  REPEATING: "text-accent",
  COMPLETED: "text-success",
};

export function StatusLabel({ status, className }: { status: MediaListStatus; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1 text-text-secondary", className)}>
      <span className={cn("text-[10px] leading-none", STATUS_TONE[status] ?? "text-text-muted")} aria-hidden>
        {STATUS_GLYPH[status]}
      </span>
      {statusLabel(status)}
    </span>
  );
}

// ─── Cover ──────────────────────────────────────────────────────────────────

export function Cover({
  entry,
  className,
  size = "large",
}: {
  entry: { media: { coverImage: CoverImage } };
  className?: string;
  size?: "large" | "medium";
}) {
  const src =
    size === "medium"
      ? (entry.media.coverImage.medium ?? entry.media.coverImage.large)
      : (entry.media.coverImage.large ?? entry.media.coverImage.medium);
  return src ? (
    <Img src={src} loading="lazy" className={cn("object-cover", className)} />
  ) : (
    <div
      className={cn("bg-surface-active", className)}
      style={entry.media.coverImage.color ? { backgroundColor: entry.media.coverImage.color } : undefined}
    />
  );
}

/** Small accent badge for aired-but-unwatched episodes. */
export function NewBadge({ count, className }: { count: number; className?: string }) {
  if (count <= 0) return null;
  return (
    <span
      className={cn(
        "rounded bg-accent px-1.5 py-0.5 text-[10px] font-bold tabular-nums leading-none text-accent-fg pointer-coarse:text-[11px]",
        className,
      )}
    >
      {count} new
    </span>
  );
}

/**
 * Shared poster/artwork link to a media detail page. Omits overriding
 * `aria-label` so child badges (new count, airing status, score) stay exposed
 * in the accessibility tree, rendering an sr-only title only when no visible
 * title sits inside the link.
 */
export function MediaPosterLink({
  mediaId,
  title,
  hasVisibleTitle = false,
  className,
  children,
  ...rest
}: {
  mediaId: number;
  title: string;
  /** Set true when `children` already renders the visible title inside the link. */
  hasVisibleTitle?: boolean;
  className?: string;
  children: ReactNode;
} & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href" | "aria-label" | "className" | "children">) {
  return (
    <Link
      to="/media/$id"
      params={{ id: String(mediaId) }}
      className={cn("relative block overflow-hidden bg-surface-active", className)}
      {...rest}
    >
      {!hasVisibleTitle ? (
        <>
          <span className="sr-only">{title}</span>{" "}
        </>
      ) : null}
      {children}
    </Link>
  );
}

// ─── Poster card (§10) ──────────────────────────────────────────────────────

export function PosterCard({
  entry,
  quickMark,
  hideStatus,
}: {
  entry: MediaListEntry;
  /** Show the "✓ Ep N" quick action (watching / rewatching only). */
  quickMark?: boolean;
  /** In a view that's already one status, the label just repeats. */
  hideStatus?: boolean;
}) {
  const title = mediaDisplayTitle(entry.media);
  const ratio = progressRatio(entry);
  const score = userScore10(entry);
  const fresh = newEpisodes(entry);
  const showProgress = isInProgress(entry) || entry.status === "PAUSED";
  const canMark = quickMark && canMarkNext(entry);
  const hover = useAnimeHoverCard(entry.media);

  return (
    <article {...animeTarget(entry.media)} className="group flex min-w-0 flex-col">
      <MediaPosterLink
        mediaId={entry.media.id}
        title={title}
        className="aspect-[2/3] rounded-lg ring-1 ring-border"
        {...hover.trigger}
      >
        <Cover
          entry={entry}
          className="h-full w-full transition-transform duration-200 group-hover:scale-[1.02]"
        />
        <NewBadge count={fresh} className="absolute left-2 top-2" />
      </MediaPosterLink>
      {hover.card}

      <div className="mt-2 flex min-w-0 flex-1 flex-col gap-1.5">
        <Link
          to="/media/$id"
          params={{ id: String(entry.media.id) }}
          className="toki-hit line-clamp-2 text-[13px] font-semibold leading-snug text-text transition-colors hover:text-accent"
        >
          {title}
        </Link>

        {showProgress ? (
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] tabular-nums text-text-muted">{episodeText(entry)}</span>
              {canMark ? <MarkWatchedButton entry={entry} /> : null}
            </div>
            {ratio != null ? <ProgressBar ratio={ratio} label={`${title} progress`} /> : null}
          </div>
        ) : null}

        {!hideStatus || score != null ? (
          <div className="mt-auto flex items-center justify-between gap-2 text-[11px]">
            {hideStatus ? <span /> : <StatusLabel status={entry.status} />}
            {score != null ? (
              <span className="tabular-nums text-text-secondary">
                <span className="text-accent" aria-hidden="true">★</span> {formatScore(score)}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
    </article>
  );
}

// ─── Loading skeleton (§32) ─────────────────────────────────────────────────

export function PosterSkeletonGrid({ count = 12 }: { count?: number }) {
  return (
    <div className="grid grid-cols-[repeat(auto-fill,minmax(148px,1fr))] gap-x-4 gap-y-6" aria-hidden>
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="space-y-2">
          <div className="aspect-[2/3] animate-pulse rounded-lg bg-surface" />
          <div className="h-3 w-4/5 animate-pulse rounded bg-surface" />
          <div className="h-2.5 w-1/2 animate-pulse rounded bg-surface" />
        </div>
      ))}
    </div>
  );
}
