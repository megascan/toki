import { Link } from "@tanstack/react-router";
import {
  ArrowRight,
  CalendarDays,
  CheckCircle2,
  Flame,
  History,
  type LucideIcon,
  Play,
  Search,
  Trophy,
} from "lucide-react";
import { useMemo } from "react";
import { useAnimeHoverCard } from "@/components/AnimeHoverCard";
import { animeTarget } from "@/components/AnimeMenu";
import {
  Cover,
  episodeText,
  NewBadge,
  PosterCard,
  ProgressBar,
} from "@/components/anime";
import { ForYouSection, OutsideUsualSection } from "@/components/ForYou";
import { HotHero } from "@/components/HotHero";
import { Img } from "@/components/Img";
import { InstallHint } from "@/components/InstallHint";
import { canMarkNext, MarkWatchedButton } from "@/components/MarkWatched";
import { OfflineNotice } from "@/components/OfflineNotice";
import { Rise } from "@/components/Rise";
import { SetupBanner } from "@/components/SetupBanner";
import { SectionHeading, Shelf } from "@/components/Shelf";
import { mediaDisplayTitle, type TrendingCover } from "@/lib/anilist/api";
import {
  type BrowseFilters,
  seasonLabel,
  seasonOf,
} from "@/lib/anilist/browse";
import {
  activityText,
  clockTime,
  continueOrder,
  formatScore,
  formatWatchTime,
  greeting,
  groupByDay,
  type ListStats,
  listStats,
  type Milestone,
  newEpisodes,
  nextMilestone,
  progressRatio,
  type ScheduleDay,
  topGenres,
  weekSchedule,
} from "@/lib/anilist/derive";
import { useAllEntries, useTrendingCovers } from "@/lib/anilist/hooks";
import type { MediaListEntry, Viewer } from "@/lib/anilist/types";
import { useAuth } from "@/lib/auth-context";
import { formatClock, type ResumePoint, useResumes } from "@/lib/player/resume";
import { formatTimeUntil } from "@/lib/time";
import { cn } from "@/lib/utils";

const PAGE = "mx-auto w-full max-w-[1440px] px-6 @5xl:px-8";

/**
 * Dashboard (design.md §13). One focal point up top — a full-height hero of
 * what's hot right now (HotHero) — then your side: greeting + Continue
 * watching, what airs this week, what you've done, and discovery. The artwork
 * supplies the colour, as in onboarding.
 */
export function HomePage() {
  const { viewer } = useAuth();
  const {
    all,
    isLoading,
    isError,
    error,
    data,
    fromCache,
    cachedAt,
    isFetching,
    refetch,
  } = useAllEntries();

  const continueRows = useMemo(() => continueOrder(all), [all]);
  const planning = useMemo(
    () => all.filter((e) => e.status === "PLANNING"),
    [all],
  );
  const stats = useMemo(() => listStats(all), [all]);
  const genres = useMemo(() => topGenres(all), [all]);
  const week = useMemo(() => weekSchedule(all), [all]);
  const recent = useMemo(
    () =>
      [...all]
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
        .slice(0, 6),
    [all],
  );

  // Nothing in progress → offer the backlog instead, so Home still has a next step.
  const continueList = continueRows.length ? continueRows : planning;
  const visibleContinue = useMemo(
    () => continueList.slice(0, 24),
    [continueList],
  );
  const continueMediaIds = useMemo(
    () => visibleContinue.map((e) => e.media.id),
    [visibleContinue],
  );
  const { data: resumes } = useResumes(continueMediaIds);

  const waiting = continueRows.reduce((n, e) => n + newEpisodes(e), 0);
  const waitingShows = continueRows.filter((e) => newEpisodes(e) > 0).length;
  const subtitle =
    waiting > 0
      ? `${waiting} new episode${waiting === 1 ? "" : "s"} waiting${waitingShows > 1 ? ` across ${waitingShows} shows` : ""}.`
      : continueRows.length
        ? "You're all caught up."
        : planning.length
          ? "Nothing in progress — how about something from your list?"
          : "Let's find something to watch.";

  const loading = isLoading && !data;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      {/* The page's focal point: what's hot right now, full height. */}
      <HotHero />

      {/* Notices go under the hero so it always opens the page at full height. */}
      <div className={cn(PAGE, "space-y-3 pt-6 empty:hidden")}>
        <InstallHint />
        <SetupBanner />
        {fromCache && data ? (
          <OfflineNotice
            cachedAt={cachedAt}
            retrying={isFetching}
            onRetry={refetch}
          />
        ) : null}
        {isError && !data ? (
          <p
            className="rounded-md border border-error/40 bg-error/10 px-3 py-2 text-sm text-error"
            role="alert"
          >
            {(error as Error)?.message ?? "Couldn't load your list."}
          </p>
        ) : null}
      </div>

      {loading ? (
        <HomeSkeleton />
      ) : (
        <div className={cn(PAGE, "space-y-10 pb-12 pt-6")}>
          <Rise i={1}>
            <section className="space-y-4" aria-label="Continue watching">
              <Greeting viewer={viewer} subtitle={subtitle} />
              {continueList.length ? (
                <Shelf
                  title={
                    continueRows.length
                      ? "Continue watching"
                      : "Start something from your list"
                  }
                  count={continueList.length}
                  action={
                    <ViewAll
                      status={continueRows.length ? "CURRENT" : "PLANNING"}
                    />
                  }
                >
                  {visibleContinue.map((e) => (
                    <ContinueCard
                      key={e.id}
                      entry={e}
                      resume={resumes?.[e.media.id] ?? null}
                    />
                  ))}
                </Shelf>
              ) : null}
            </section>
          </Rise>

          {!all.length ? (
            <EmptyHome />
          ) : (
            <>
              <Rise i={3}>
                <ThisWeek days={week} />
              </Rise>

              <Rise
                i={4}
                className="grid grid-cols-[minmax(0,1fr)] items-start gap-6 @4xl:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]"
              >
                <WatchingStats
                  stats={stats}
                  milestone={nextMilestone(stats)}
                  genres={genres}
                />
                <RecentActivity entries={recent} />
              </Rise>

              <ForYouSection i={5} />
              <OutsideUsualSection i={6} />

              {planning.length ? (
                <Rise i={7}>
                  <Shelf
                    title="Plan to watch"
                    count={planning.length}
                    action={<ViewAll status="PLANNING" />}
                  >
                    {planning.slice(0, 16).map((e) => (
                      <div key={e.id} className="w-[148px] shrink-0">
                        <PosterCard entry={e} />
                      </div>
                    ))}
                  </Shelf>
                </Rise>
              ) : null}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function ViewAll({ status }: { status: "CURRENT" | "PLANNING" }) {
  return (
    <Link
      to="/library"
      search={{ status }}
      className="inline-flex h-7 pointer-coarse:h-10 items-center gap-1 rounded-md px-2 text-xs font-medium text-text-secondary transition-colors duration-150 hover:bg-surface-hover hover:text-text"
    >
      View all
      <ArrowRight className="size-3.5" aria-hidden />
    </Link>
  );
}

function Greeting({
  viewer,
  subtitle,
}: {
  viewer: Viewer | null;
  subtitle: string;
}) {
  const avatar = viewer?.avatar.medium ?? viewer?.avatar.large;
  return (
    <header className="toki-rise flex items-center gap-3">
      {avatar ? (
        <Img
          src={avatar}
          fade={false}
          className="size-10 shrink-0 rounded-lg object-cover ring-1 ring-border"
        />
      ) : null}
      <div className="min-w-0">
        <h1 className="truncate text-[17px] font-semibold tracking-tight text-text">
          {greeting()}
          {viewer ? `, ${viewer.name}` : ""}
        </h1>
        <p className="truncate text-sm text-text-secondary">{subtitle}</p>
      </div>
    </header>
  );
}

// ─── Continue watching shelf ────────────────────────────────────────────────────

function ContinueCard({
  entry,
  resume,
}: {
  entry: MediaListEntry;
  resume: ResumePoint | null;
}) {
  const title = mediaDisplayTitle(entry.media);
  const ratio = progressRatio(entry);
  const fresh = newEpisodes(entry);
  const airing = entry.media.nextAiringEpisode;
  const art = entry.media.bannerImage ?? entry.media.coverImage.large;
  const hover = useAnimeHoverCard(entry.media);
  // Mid-way through the next episode (here or on another device)?
  const midway =
    resume && resume.episode > entry.progress && resume.duration > 0
      ? resume
      : null;

  return (
    <article
      {...animeTarget(entry.media)}
      className="group flex w-[272px] shrink-0 flex-col overflow-hidden rounded-lg border border-border bg-surface transition-[background-color,border-color,transform] duration-150 hover:-translate-y-0.5 hover:border-text-muted/30 hover:bg-surface-hover"
    >
      <Link
        to="/media/$id"
        params={{ id: String(entry.media.id) }}
        className="relative block h-[136px] overflow-hidden bg-surface-active"
        aria-label={`${title} — continue from episode ${entry.progress + 1}`}
        {...hover.trigger}
      >
        {art ? (
          <Img
            src={art}
            loading="lazy"
            className={cn(
              "h-full w-full object-cover transition-transform duration-300 ease-[var(--ease-fluid)] group-hover:scale-[1.02]",
              !entry.media.bannerImage && "object-[center_25%]",
            )}
          />
        ) : null}
        <div className="absolute inset-0 bg-gradient-to-t from-bg/95 via-bg/30 to-transparent" />
        <NewBadge count={fresh} className="absolute left-2.5 top-2.5" />
        <span className="absolute right-2.5 top-2.5 flex size-8 scale-90 items-center justify-center rounded-full bg-accent text-accent-fg opacity-0 transition-[opacity,transform] duration-150 group-focus-within:opacity-100 group-hover:scale-100 group-hover:opacity-100">
          <Play className="size-3.5 translate-x-px fill-current" aria-hidden />
        </span>
        <div className="absolute inset-x-3 bottom-2.5 line-clamp-2 text-[13px] font-semibold leading-snug text-text">
          {title}
        </div>
        {midway ? (
          <div
            className="absolute inset-x-0 bottom-0 h-[3px] bg-white/20"
            aria-hidden
          >
            <div
              className="h-full bg-accent"
              style={{
                width: `${Math.min(100, (midway.at / midway.duration) * 100)}%`,
              }}
            />
          </div>
        ) : null}
      </Link>
      {hover.card}

      <div className="space-y-2 px-3 pb-3 pt-2.5">
        <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
          <span className="text-text-secondary">
            {midway
              ? `Ep ${midway.episode} · ${formatClock(midway.duration - midway.at)} left`
              : episodeText(entry)}
          </span>
          {airing?.episode != null && airing.timeUntilAiring != null ? (
            <span className="text-text-muted">
              next in {formatTimeUntil(airing.timeUntilAiring)}
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-2">
          <div className="flex-1">
            {ratio != null ? (
              <ProgressBar ratio={ratio} label={`${title} progress`} />
            ) : (
              <div className="h-1 rounded-full bg-border" />
            )}
          </div>
          {canMarkNext(entry) ? <MarkWatchedButton entry={entry} /> : null}
        </div>
      </div>
    </article>
  );
}

// ─── This week (airing calendar) ────────────────────────────────────────────

/** Narrow panels (phones): the week as a list of days that have something airing. */
function WeekAgenda({ days }: { days: ScheduleDay[] }) {
  return (
    <ol className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-surface @3xl:hidden">
      {days
        .filter((d) => d.items.length)
        .map((d) => (
          <li
            key={d.date.getTime()}
            className={cn("p-2", d.isToday && "bg-accent/[0.06]")}
          >
            <div className="flex items-baseline gap-1.5 px-1 pb-1">
              <span
                className={cn("toki-section-title", d.isToday && "text-accent")}
              >
                {d.isToday
                  ? "Today"
                  : d.date.toLocaleDateString(undefined, { weekday: "long" })}
              </span>
              <span className="text-xs tabular-nums text-text-muted">
                {d.date.toLocaleDateString(undefined, {
                  month: "short",
                  day: "numeric",
                })}
              </span>
            </div>
            <ul>
              {d.items.map((e) => (
                <li key={e.id}>
                  <AiringItem entry={e} />
                </li>
              ))}
            </ul>
          </li>
        ))}
    </ol>
  );
}

function ThisWeek({ days }: { days: ScheduleDay[] }) {
  const count = days.reduce((n, d) => n + d.items.length, 0);
  return (
    <section className="space-y-3" aria-labelledby="week-title">
      <SectionHeading
        id="week-title"
        title={
          <span className="inline-flex items-center gap-2">
            <CalendarDays className="size-4 text-accent" aria-hidden />
            This week
          </span>
        }
        subtitle={
          count
            ? `${count} episode${count === 1 ? "" : "s"} airing from your list`
            : "Nothing you're watching or planning airs in the next 7 days."
        }
      />
      {count ? <WeekAgenda days={days} /> : null}
      {count ? (
        <div className="hidden overflow-x-auto rounded-lg border border-border @3xl:block">
          <ol className="grid min-w-[56rem] grid-cols-7">
            {days.map((d, i) => (
              <li
                key={d.date.getTime()}
                className={cn(
                  "min-h-[148px] p-2",
                  i > 0 && "border-l border-border",
                  d.isToday ? "bg-accent/[0.06]" : "bg-surface",
                )}
              >
                <div className="mb-1.5 flex items-baseline gap-1.5 px-1">
                  <span
                    className={cn(
                      "toki-section-title",
                      d.isToday && "text-accent",
                    )}
                  >
                    {d.isToday
                      ? "Today"
                      : d.date.toLocaleDateString(undefined, {
                          weekday: "short",
                        })}
                  </span>
                  <span className="text-xs tabular-nums text-text-muted">
                    {d.date.getDate()}
                  </span>
                </div>
                {d.items.length ? (
                  <ul className="space-y-0.5">
                    {d.items.map((e) => (
                      <li key={e.id}>
                        <AiringItem entry={e} />
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="px-1 text-xs text-text-muted">
                    <span aria-hidden>—</span>
                    <span className="sr-only">Nothing airing</span>
                  </p>
                )}
              </li>
            ))}
          </ol>
        </div>
      ) : null}
    </section>
  );
}

function AiringItem({ entry }: { entry: MediaListEntry }) {
  const next = entry.media.nextAiringEpisode!;
  const hover = useAnimeHoverCard(entry.media);
  return (
    <Link
      {...animeTarget(entry.media)}
      to="/media/$id"
      params={{ id: String(entry.media.id) }}
      className="flex gap-2 rounded-md p-1 transition-colors hover:bg-surface-hover"
      {...hover.trigger}
    >
      {hover.card}
      <Cover
        entry={entry}
        size="medium"
        className="h-12 w-8 shrink-0 rounded-sm"
      />
      <span className="min-w-0 flex-1">
        <span className="block text-xs font-semibold tabular-nums text-text-secondary">
          {clockTime(next.airingAt!)}
        </span>
        <span className="line-clamp-2 text-xs leading-snug text-text">
          {mediaDisplayTitle(entry.media)}
        </span>
        <span className="block truncate text-xs tabular-nums text-text-muted">
          Ep {next.episode}
          {entry.status === "PLANNING" ? " · planned" : ""}
        </span>
      </span>
    </Link>
  );
}

// ─── Your watching (§14 stats, §17 milestones) ──────────────────────────────

const MILESTONE_UNIT: Record<Milestone["kind"], string> = {
  episodes: "episodes",
  completed: "anime completed",
};

function WatchingStats({
  stats,
  milestone,
  genres,
}: {
  stats: ListStats;
  milestone: Milestone | null;
  genres: string[];
}) {
  const time = formatWatchTime(stats.minutes);
  const supporting = [
    { label: "Watch time", value: time.value, unit: time.unit },
    {
      label: "Completed",
      value: stats.completed.toLocaleString(),
      unit: "anime",
    },
    {
      label: "Mean score",
      value:
        stats.meanScore != null
          ? formatScore(Math.round(stats.meanScore * 10) / 10)
          : "—",
      unit: stats.meanScore != null ? "/ 10" : "",
    },
  ];

  return (
    <section
      className="flex flex-col rounded-lg border border-border bg-surface p-5"
      aria-labelledby="stats-title"
    >
      <h2 id="stats-title" className="toki-section-title">
        Your watching
      </h2>

      <div className="mt-3 flex flex-wrap items-end justify-between gap-x-8 gap-y-5">
        <div>
          <div className="text-[48px] font-bold leading-none tracking-tight tabular-nums text-text">
            {stats.episodes.toLocaleString()}
          </div>
          <div className="mt-2 text-sm text-text-secondary">
            episodes across {stats.total.toLocaleString()}{" "}
            {stats.total === 1 ? "title" : "titles"}
          </div>
        </div>
        <dl className="flex flex-wrap gap-x-6 gap-y-4 @6xl:gap-x-8">
          {supporting.map((s) => (
            <div key={s.label}>
              <dt className="toki-label">{s.label}</dt>
              <dd className="mt-1.5 flex items-baseline gap-1">
                <span className="text-[22px] font-bold leading-none tracking-tight tabular-nums text-text">
                  {s.value}
                </span>
                {s.unit ? (
                  <span className="text-xs text-text-muted">{s.unit}</span>
                ) : null}
              </dd>
            </div>
          ))}
        </dl>
      </div>

      {milestone ? <MilestoneBar milestone={milestone} /> : null}

      {genres.length ? (
        <div className="flex flex-wrap items-center gap-1.5 pt-4">
          <span className="mr-1 text-xs text-text-muted">You mostly watch</span>
          {genres.map((g) => (
            <Link
              key={g}
              to="/search"
              search={{ genres: [g] }}
              className="rounded-md bg-surface-active px-2 py-0.5 text-xs font-medium text-text-secondary pointer-coarse:px-3 pointer-coarse:py-2 transition-colors hover:bg-surface-hover hover:text-text"
            >
              {g}
            </Link>
          ))}
        </div>
      ) : null}
    </section>
  );
}

function MilestoneBar({ milestone: m }: { milestone: Milestone }) {
  const unit = MILESTONE_UNIT[m.kind];
  const toGo = m.target - m.current;
  return (
    <div className="mt-5 rounded-md border border-border bg-bg/50 p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span className="inline-flex items-center gap-2 text-[13px] font-semibold text-text">
          <Trophy className="size-4 text-accent" aria-hidden />
          Next up: {m.target.toLocaleString()} {unit}
        </span>
        <span className="text-xs tabular-nums text-text-secondary">
          {toGo.toLocaleString()} to go
        </span>
      </div>
      <ProgressBar
        ratio={(m.current - m.previous) / (m.target - m.previous)}
        label={`Progress to ${m.target} ${unit}`}
        className="mt-2.5"
      />
      {m.previous > 0 ? (
        <p className="mt-2 inline-flex items-center gap-1.5 text-xs text-text-muted">
          <CheckCircle2 className="size-3.5 text-success" aria-hidden />
          {m.previous.toLocaleString()} {unit} reached
        </p>
      ) : null}
    </div>
  );
}

/** §19: compact, grouped by day. AniList only keeps each entry's latest change. */
function RecentActivity({ entries }: { entries: MediaListEntry[] }) {
  const groups = groupByDay(
    entries.filter((e) => e.updatedAt),
    (e) => e.updatedAt!,
  );
  return (
    <section
      className="rounded-lg border border-border bg-surface p-5"
      aria-labelledby="activity-title"
    >
      <h2
        id="activity-title"
        className="toki-section-title flex items-center gap-1.5"
      >
        <History className="size-3.5" aria-hidden />
        Recently
      </h2>
      {groups.length ? (
        <div className="mt-3 space-y-3">
          {groups.map((g) => (
            <div key={g.label}>
              <div className="mb-1 text-xs font-medium text-text-secondary">
                {g.label}
              </div>
              <ul className="space-y-0.5">
                {g.items.map((e) => (
                  <RecentItem key={e.id} entry={e} />
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : (
        <p className="mt-3 text-sm text-text-muted">
          Changes to your list show up here.
        </p>
      )}
    </section>
  );
}

// ─── Empty + loading ────────────────────────────────────────────────────────

/** First visit with an empty list: the onboarding's voice and cover wall, pointing at three ways in. */
function EmptyHome() {
  const now = seasonOf();
  const ways: {
    icon: LucideIcon;
    title: string;
    body: string;
    search: BrowseFilters;
  }[] = [
    {
      icon: Flame,
      title: "See what's trending",
      body: "What everyone's watching right now.",
      search: { sort: "trending" },
    },
    {
      icon: CalendarDays,
      title: `Browse ${seasonLabel(now.season, now.year)}`,
      body: "Everything airing this season.",
      search: {
        season: now.season,
        yearFrom: now.year,
        yearTo: now.year,
        sort: "popularity",
      },
    },
    {
      icon: Search,
      title: "Look something up",
      body: "Already have a show in mind?",
      search: {},
    },
  ];

  return (
    <section className="toki-rise grid overflow-hidden rounded-lg border border-border bg-surface @4xl:grid-cols-2">
      <div className="space-y-6 p-6 @3xl:p-10">
        <header className="space-y-2">
          <div className="toki-section-title">Fresh start</div>
          <h2 className="text-[26px] font-semibold leading-tight tracking-tight text-text">
            Your list is empty — let's fix that.
          </h2>
          <p className="text-[15px] leading-relaxed text-text-secondary">
            Add a few shows and Home fills up with what's next, what airs this
            week, and picks made for you.
          </p>
        </header>
        <ul className="space-y-3">
          {ways.map(({ icon: Icon, title, body, search }) => (
            <li key={title}>
              <Link
                to="/search"
                search={search}
                className="group flex items-center gap-3 rounded-lg border border-border bg-bg/40 p-3.5 transition-colors hover:border-accent/50 hover:bg-surface-hover"
              >
                <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-accent/10 text-accent">
                  <Icon className="size-[18px]" aria-hidden />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-semibold text-text">
                    {title}
                  </span>
                  <span className="block text-[13px] text-text-secondary">
                    {body}
                  </span>
                </span>
                <ArrowRight
                  className="size-4 shrink-0 text-text-muted transition-colors group-hover:text-accent"
                  aria-hidden
                />
              </Link>
            </li>
          ))}
        </ul>
      </div>
      <TrendingWall />
    </section>
  );
}

function RecentItem({ entry }: { entry: MediaListEntry }) {
  const hover = useAnimeHoverCard(entry.media);
  return (
    <li {...animeTarget(entry.media)}>
      <Link
        to="/media/$id"
        params={{ id: String(entry.media.id) }}
        className="-mx-1.5 flex items-center gap-2.5 rounded-md p-1.5 transition-colors hover:bg-surface-hover"
        {...hover.trigger}
      >
        <Cover
          entry={entry}
          size="medium"
          className="h-9 w-6 shrink-0 rounded-sm"
        />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[13px] text-text">
            {mediaDisplayTitle(entry.media)}
          </div>
          <div className="truncate text-xs text-text-muted">
            {activityText(entry)}
          </div>
        </div>
        <span className="shrink-0 text-xs tabular-nums text-text-muted">
          {clockTime(entry.updatedAt!)}
        </span>
      </Link>
      {hover.card}
    </li>
  );
}

/** Same wall as onboarding, but each cover opens its show. */
function TrendingWall() {
  const { data } = useTrendingCovers();
  const covers = (data ?? []).filter((m) => m.coverImage.large).slice(0, 12);
  if (!covers.length) return null;
  const columns = [0, 1, 2].map((c) => ({
    id: `trending-col-${c}`,
    offset: c === 1,
    items: covers.filter((_, i) => i % 3 === c),
  }));
  return (
    <div className="relative hidden min-h-[420px] overflow-hidden border-l border-border bg-nav @4xl:block">
      <div className="absolute inset-0 grid grid-cols-3 gap-3 p-3">
        {columns.map((col) => (
          <div
            key={col.id}
            className={cn("flex flex-col gap-3", col.offset && "-mt-20")}
          >
            {col.items.map((m) => (
              <TrendingTile key={m.id} media={m} />
            ))}
          </div>
        ))}
      </div>
      <div className="pointer-events-none absolute inset-y-0 left-0 w-24 bg-gradient-to-r from-surface to-transparent" />
      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-32 bg-gradient-to-t from-surface to-transparent" />
      <div className="pointer-events-none absolute bottom-4 right-4 rounded-md bg-bg/80 px-2.5 py-1 text-[11px] font-medium text-text-secondary ring-1 ring-border">
        Trending on AniList right now
      </div>
    </div>
  );
}

function TrendingTile({ media }: { media: TrendingCover }) {
  const hover = useAnimeHoverCard(media);
  return (
    <>
      <Link
        {...animeTarget(media)}
        to="/media/$id"
        params={{ id: String(media.id) }}
        aria-label={mediaDisplayTitle(media)}
        className="block overflow-hidden rounded-lg transition-transform duration-200 hover:scale-[1.02]"
        {...hover.trigger}
      >
        <Cover entry={{ media }} className="aspect-[2/3] w-full" />
      </Link>
      {hover.card}
    </>
  );
}

/** Your side of Home while the list loads (the hero has its own placeholder). */
function HomeSkeleton() {
  return (
    <div className={cn(PAGE, "space-y-10 pb-12 pt-6")} aria-hidden>
      <div className="space-y-4">
        <div className="flex items-center gap-3">
          <div className="size-10 animate-pulse rounded-lg bg-surface" />
          <div className="space-y-2">
            <div className="h-3.5 w-48 animate-pulse rounded bg-surface" />
            <div className="h-3 w-64 animate-pulse rounded bg-surface" />
          </div>
        </div>
        <div className="flex gap-3 overflow-hidden">
          {Array.from({ length: 4 }, (_, idx) => `home-skeleton-${idx}`).map(
            (skeletonKey) => (
              <div
                key={skeletonKey}
                className="h-[214px] w-[272px] shrink-0 animate-pulse rounded-lg bg-surface"
              />
            ),
          )}
        </div>
      </div>
      <div className="space-y-3">
        <div className="h-4 w-32 animate-pulse rounded bg-surface" />
        <div className="h-[148px] animate-pulse rounded-lg bg-surface" />
      </div>
    </div>
  );
}
