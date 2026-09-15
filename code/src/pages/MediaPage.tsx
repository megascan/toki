import { useEffect, useMemo, useState } from "react";
import { Link, useParams } from "@tanstack/react-router";
import { mediaDisplayTitle } from "@/lib/anilist/api";
import {
  useDeleteListEntry,
  useEntryForMedia,
  useMedia,
  useSaveListEntry,
} from "@/lib/anilist/hooks";
import type { MediaListStatus } from "@/lib/anilist/types";
import {
  defaultQueryFromTitles,
  getTitleMap,
  playerPlay,
  playerPlayEmbedded,
  playerResolveWithFallback,
  playerSessionActive,
  playerStop,
  setTitleMap,
  providerMaxFromError,
} from "@/lib/player/api";
import { EmbeddedPlayer } from "@/components/EmbeddedPlayer";
import { cn, statusLabel } from "@/lib/utils";

const STATUSES: MediaListStatus[] = [
  "CURRENT",
  "PLANNING",
  "COMPLETED",
  "PAUSED",
  "DROPPED",
  "REPEATING",
];

const QUALITIES = [
  { value: "best", label: "Best" },
  { value: "1080", label: "1080" },
  { value: "720", label: "720" },
  { value: "480", label: "480" },
  { value: "360", label: "360" },
] as const;

function stripHtml(html: string | null | undefined): string {
  if (!html) return "";
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?i>/gi, "")
    .replace(/<\/?b>/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .trim();
}

function formatFuzzy(d?: { year: number | null; month: number | null; day: number | null } | null) {
  if (!d?.year) return null;
  const m = d.month != null ? String(d.month).padStart(2, "0") : "??";
  const day = d.day != null ? String(d.day).padStart(2, "0") : "??";
  return `${d.year}.${m}.${day}`;
}

function formatCountdown(seconds: number | null | undefined): string | null {
  if (seconds == null || seconds < 0) return null;
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const parts: string[] = [];
  if (d) parts.push(`${d}d`);
  if (h || d) parts.push(`${h}h`);
  parts.push(`${m}m`);
  return parts.join(" ");
}

function mediaStatusLabel(status: string | null | undefined): string {
  switch (status) {
    case "RELEASING":
      return "RELEASING";
    case "FINISHED":
      return "FINISHED";
    case "NOT_YET_RELEASED":
      return "UPCOMING";
    case "CANCELLED":
      return "CANCELLED";
    case "HIATUS":
      return "HIATUS";
    default:
      return status ?? "";
  }
}

export function MediaPage() {
  const { id } = useParams({ from: "/authed/media/$id" });
  const mediaId = Number(id);
  const mediaQuery = useMedia(mediaId);
  const entryQuery = useEntryForMedia(mediaId);
  const save = useSaveListEntry();
  const remove = useDeleteListEntry();
  const [scoreDraft, setScoreDraft] = useState<string | null>(null);
  const [notesDraft, setNotesDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [playMsg, setPlayMsg] = useState<string | null>(null);
  const [epFilter, setEpFilter] = useState("");

  const [queryDraft, setQueryDraft] = useState("");
  const [selectNth, setSelectNth] = useState(1);
  const [quality, setQuality] = useState<string>("best");
  const [episode, setEpisode] = useState(1);
  const [playBusy, setPlayBusy] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [embed, setEmbed] = useState<{
    playlistUrl: string;
    subtitleUrl?: string;
    title: string;
  } | null>(null);
  const [matchOpen, setMatchOpen] = useState(false);
  const [providerMaxEp, setProviderMaxEp] = useState<number | null>(null);

  const media = mediaQuery.data;
  const entry = entryQuery.data;
  const scoreValue = scoreDraft ?? (entry && entry.score > 0 ? String(entry.score) : "");
  const notesValue = notesDraft ?? entry?.notes ?? "";

  const totalEps = media?.episodes ?? null;
  const watched = entry?.progress ?? 0;
  /** Highest episode the stream source is likely to have (AniList next airing − 1). */
  const maxReleased = useMemo(() => {
    const next = media?.nextAiringEpisode?.episode;
    let cap = Math.max(watched, 1);
    if (next != null && next > 1) cap = next - 1;
    else if (media?.status === "RELEASING" && watched > 0) cap = watched;
    else if (totalEps != null && totalEps > 0) cap = totalEps;
    // Stream provider may lag AniList / split cours (e.g. AniList 24, provider 12).
    if (providerMaxEp != null) cap = Math.min(cap, providerMaxEp);
    return Math.max(1, cap);
  }, [media?.nextAiringEpisode?.episode, media?.status, totalEps, watched, providerMaxEp]);

  const episodes = useMemo(() => {
    // Show full season count when known, else a bit past released for airing shows.
    const n =
      totalEps && totalEps > 0
        ? totalEps
        : Math.max(maxReleased + 2, watched + 2, 12);
    return Array.from({ length: n }, (_, i) => i + 1);
  }, [totalEps, maxReleased, watched]);

  const filteredEps = useMemo(() => {
    const q = epFilter.trim();
    if (!q) return episodes;
    return episodes.filter((e) => String(e).includes(q));
  }, [episodes, epFilter]);

  useEffect(() => {
    if (!media) return;
    let cancelled = false;
    void (async () => {
      const map = await getTitleMap(media.id);
      if (cancelled) return;
      if (map) {
        setQueryDraft(map.aniCliQuery);
        setSelectNth(map.aniCliSelectNth ?? 1);
        if (map.preferredQuality) setQuality(map.preferredQuality);
      } else {
        setQueryDraft(defaultQueryFromTitles(media.title));
      }
      const next = Math.max(1, (entry?.progress ?? 0) + 1);
      const nextAir = media.nextAiringEpisode?.episode;
      const cap =
        nextAir != null && nextAir > 1
          ? nextAir - 1
          : media.episodes != null && media.episodes > 0
            ? media.episodes
            : next;
      setEpisode(Math.min(next, Math.max(1, cap)));
    })();
    return () => {
      cancelled = true;
    };
  }, [media, entry?.progress]);

  useEffect(() => {
    const t = window.setInterval(() => {
      void playerSessionActive().then(setPlaying);
    }, 2000);
    return () => window.clearInterval(t);
  }, []);

  async function saveStatus(status: MediaListStatus) {
    setError(null);
    try {
      await save.mutateAsync({
        id: entry?.id,
        mediaId,
        status,
        progress: entry?.progress,
        score: entry?.score,
        notes: entry?.notes,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Save failed");
    }
  }

  async function setProgressTo(ep: number) {
    setError(null);
    const total = media?.episodes;
    let next = Math.max(0, ep);
    if (total != null) next = Math.min(next, total);
    const completed = total != null && next >= total;
    try {
      await save.mutateAsync({
        id: entry?.id,
        mediaId,
        progress: next,
        status: completed ? "COMPLETED" : (entry?.status ?? "CURRENT"),
        score: entry?.score,
        notes: entry?.notes,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Save failed");
    }
  }

  async function saveScore() {
    const raw = scoreValue.trim();
    const score = raw === "" ? 0 : Number(raw);
    if (!Number.isFinite(score) || score < 0 || score > 100) {
      setError("Score must be 0–100, or blank to clear.");
      return;
    }
    setError(null);
    try {
      await save.mutateAsync({
        id: entry?.id,
        mediaId,
        score,
        status: entry?.status ?? "PLANNING",
        progress: entry?.progress,
        notes: entry?.notes,
      });
      setScoreDraft(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Save failed");
    }
  }

  async function saveNotes() {
    setError(null);
    try {
      await save.mutateAsync({
        id: entry?.id,
        mediaId,
        notes: notesValue,
        status: entry?.status ?? "PLANNING",
        progress: entry?.progress,
        score: entry?.score,
      });
      setNotesDraft(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Save failed");
    }
  }

  async function onDelete() {
    if (!entry) return;
    if (!window.confirm("Remove this title from your AniList?")) return;
    setError(null);
    try {
      await remove.mutateAsync(entry.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Delete failed");
    }
  }

  async function onPlay(ep = episode) {
    setError(null);
    setPlayMsg(null);
    setEpisode(ep);
    if (ep > maxReleased) {
      setError(
        `Episode ${ep} isn't out on stream sources yet` +
          (media?.nextAiringEpisode?.episode != null
            ? ` (next is ep ${media.nextAiringEpisode.episode}). Try ep ${maxReleased} or lower.`
            : `. Try ep ${maxReleased} or lower.`),
      );
      return;
    }
    const q = queryDraft.trim();
    if (!q) {
      setError("Set an ani-cli search query (Match) first.");
      setMatchOpen(true);
      return;
    }
    setPlayBusy(true);
    try {
      setPlayMsg("Resolving stream…");
      const resolved = await playerResolveWithFallback({
        primaryQuery: q,
        title: media?.title,
        episode: ep,
        quality,
        selectNth: selectNth > 0 ? selectNth : undefined,
        onAttempt: (msg) => setPlayMsg(msg),
      });
      const usedQ = resolved.usedQuery ?? q;
      const usedS = resolved.usedSelectNth ?? (selectNth > 0 ? selectNth : 1);
      setQueryDraft(usedQ);
      setSelectNth(usedS);
      await setTitleMap({
        anilistMediaId: mediaId,
        aniCliQuery: usedQ,
        aniCliSelectNth: usedS,
        preferredQuality: quality,
      });
      const title = media ? `${mediaDisplayTitle(media)} · ep ${ep}` : `Episode ${ep}`;
      setPlayMsg(
        resolved.qualityLabel
          ? `${resolved.qualityLabel} · starting in-app…`
          : "Starting in-app player…",
      );
      const session = await playerPlayEmbedded({
        url: resolved.url,
        subtitleUrl: resolved.subtitleUrl,
        referrer: resolved.referrer,
        title,
      });
      setEmbed({
        playlistUrl: session.playlistUrl,
        subtitleUrl: session.subtitleUrl,
        title,
      });
      setPlaying(true);
      const matched = resolved.matchedTitle
        ? ` · matched “${resolved.matchedTitle.replace(/\s+Episode\s+\d+.*/i, "")}”`
        : "";
      setPlayMsg(`Playing in-app${matched}`);
      if (!entry || entry.status === "PLANNING") {
        void save.mutateAsync({
          id: entry?.id,
          mediaId,
          status: "CURRENT",
          progress: entry?.progress ?? Math.max(0, ep - 1),
        });
      }
    } catch (e) {
      setPlayMsg(null);
      const msg = e instanceof Error ? e.message : String(e);
      const pmax = providerMaxFromError(msg);
      if (pmax != null) {
        setProviderMaxEp(pmax);
        setEpisode((ep) => Math.min(ep, pmax));
      }
      setError(msg.replace(/\s*\[providerMax=\d+\]\s*$/, ""));
      setMatchOpen(true);
    } finally {
      setPlayBusy(false);
    }
  }

  async function onStop() {
    await playerStop();
    setEmbed(null);
    setPlaying(false);
    setPlayMsg("Stopped");
  }

  /** Same resolve path, system mpv window (fallback). */
  async function onPlayExternal(ep = episode) {
    setError(null);
    setPlayMsg(null);
    setEpisode(ep);
    const q = queryDraft.trim();
    if (!q) {
      setError("Set an ani-cli search query (Match) first.");
      setMatchOpen(true);
      return;
    }
    setPlayBusy(true);
    try {
      setPlayMsg("Resolving for mpv…");
      const resolved = await playerResolveWithFallback({
        primaryQuery: q,
        title: media?.title,
        episode: ep,
        quality,
        selectNth: selectNth > 0 ? selectNth : undefined,
        onAttempt: (msg) => setPlayMsg(msg),
      });
      setEmbed(null);
      await playerStop();
      await playerPlay({
        url: resolved.url,
        subtitleUrl: resolved.subtitleUrl,
        referrer: resolved.referrer,
        title: media ? `${mediaDisplayTitle(media)} · ep ${ep}` : `Episode ${ep}`,
      });
      setPlaying(true);
      setPlayMsg("Playing in mpv (external window)");
    } catch (e) {
      setPlayMsg(null);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setPlayBusy(false);
    }
  }


  async function onMarkWatched() {
    await setProgressTo(episode);
    setPlayMsg(`Marked ep ${episode}`);
    setEpisode(episode + 1);
  }

  if (!Number.isFinite(mediaId) || mediaId <= 0) {
    return <p className="p-6 text-sm text-error">Invalid media id.</p>;
  }
  if (mediaQuery.isLoading) {
    return <p className="p-6 text-sm text-text-muted">Loading…</p>;
  }
  if (!media) {
    return (
      <div className="space-y-3 p-6">
        <p className="text-sm text-error">Could not load this title.</p>
        <Link to="/" className="text-sm text-accent hover:underline">
          Back to library
        </Link>
      </div>
    );
  }

  const cover = media.coverImage.large ?? media.coverImage.medium;
  const banner = media.bannerImage || cover;
  const busy = save.isPending || remove.isPending;
  const genres = media.genres ?? [];
  const studios = media.studios?.nodes?.map((s) => s.name).join(", ") || null;
  const synopsis = stripHtml(media.description);
  const altTitle =
    media.title.romaji && media.title.romaji !== mediaDisplayTitle(media)
      ? media.title.romaji
      : media.title.english && media.title.english !== mediaDisplayTitle(media)
        ? media.title.english
        : null;
  const nextAir = media.nextAiringEpisode;
  const countdown = formatCountdown(nextAir?.timeUntilAiring ?? null);
  const nextAirDate =
    nextAir?.airingAt != null
      ? new Date(nextAir.airingAt * 1000).toLocaleString(undefined, {
          month: "numeric",
          day: "numeric",
          year: "numeric",
          hour: "numeric",
          minute: "2-digit",
        })
      : null;

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg">
      {/* Top crumb */}
      <div className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-2 text-[12px]">
        <Link to="/" className="text-text-muted hover:text-text">
          Library
        </Link>
        <span className="text-border">›</span>
        <span className="truncate text-text-secondary">{mediaDisplayTitle(media)}</span>
        <span className="text-border">›</span>
        <span className="text-accent">Episode {episode}</span>
      </div>

      {/* 3-pane watch layout */}
      <div className="grid min-h-0 flex-1 lg:grid-cols-[240px_minmax(0,1fr)] xl:grid-cols-[260px_minmax(0,1fr)_300px]">
        {/* ── LEFT: show meta ── */}
        <aside className="hidden min-h-0 flex-col overflow-y-auto border-r border-border bg-nav/50 p-4 lg:flex">
          <div className="overflow-hidden rounded-lg ring-1 ring-border">
            {cover ? (
              <img src={cover} alt="" className="aspect-[2/3] w-full object-cover" />
            ) : (
              <div className="aspect-[2/3] bg-surface-active" />
            )}
          </div>

          <h1 className="mt-3 text-[15px] font-semibold leading-snug text-text">
            {mediaDisplayTitle(media)}
          </h1>
          {altTitle ? <p className="mt-1 text-[12px] text-text-muted">{altTitle}</p> : null}

          <div className="mt-3 flex flex-wrap gap-1.5">
            {totalEps != null ? (
              <span className="rounded bg-surface px-2 py-0.5 text-[11px] tabular-nums text-text-secondary ring-1 ring-border">
                {totalEps} eps
              </span>
            ) : null}
            {media.status ? (
              <span
                className={cn(
                  "rounded px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide",
                  media.status === "RELEASING"
                    ? "bg-accent/15 text-accent"
                    : "bg-surface text-text-muted ring-1 ring-border",
                )}
              >
                {mediaStatusLabel(media.status)}
              </span>
            ) : null}
            {entry ? (
              <span className="rounded bg-surface px-2 py-0.5 text-[10px] font-medium text-text-secondary ring-1 ring-border">
                {statusLabel(entry.status)}
              </span>
            ) : null}
          </div>

          {synopsis ? (
            <p className="mt-3 line-clamp-6 text-[12px] leading-relaxed text-text-secondary">
              {synopsis}
            </p>
          ) : null}

          <dl className="mt-4 space-y-1.5 border-t border-border pt-3 text-[12px]">
            {(
              [
                ["Start", formatFuzzy(media.startDate)],
                ["Country", media.countryOfOrigin],
                ["Genres", genres.length ? genres.join(", ") : null],
                [
                  "Premiered",
                  media.season && media.seasonYear
                    ? `${media.season} ${media.seasonYear}`
                    : media.seasonYear
                      ? String(media.seasonYear)
                      : null,
                ],
                ["Duration", media.duration != null ? `${media.duration} min` : null],
                ["Score", media.averageScore != null ? (media.averageScore / 10).toFixed(1) : null],
                ["Studios", studios],
              ] as const
            ).map(([k, v]) =>
              v ? (
                <div key={k} className="grid grid-cols-[72px_1fr] gap-2">
                  <dt className="text-text-muted">{k}</dt>
                  <dd className="min-w-0 break-words text-text-secondary">{v}</dd>
                </div>
              ) : null,
            )}
          </dl>

          {media.siteUrl ? (
            <a
              href={media.siteUrl}
              target="_blank"
              rel="noreferrer"
              className="mt-4 text-[12px] font-medium text-accent hover:underline"
            >
              Open on AniList ↗
            </a>
          ) : null}
        </aside>

        {/* ── CENTER: stage ── */}
        <section className="flex min-h-0 min-w-0 flex-col overflow-y-auto">
          {/* Hero player stage */}
          <div className="relative aspect-video w-full shrink-0 overflow-hidden bg-black">
            {embed ? (
              <EmbeddedPlayer
                playlistUrl={embed.playlistUrl}
                subtitleUrl={embed.subtitleUrl}
                title={embed.title}
                onEnded={() => setPlayMsg("Episode ended")}
                onError={(msg) => {
                  // Ignore teardown/abort noise; keep real failures local + banner once.
                  if (/aborted|interrupted/i.test(msg)) return;
                  setError(msg);
                }}
                className="absolute inset-0"
              />
            ) : (
              <>
                {banner ? (
                  <img
                    src={banner}
                    alt=""
                    className="absolute inset-0 h-full w-full object-cover opacity-40"
                  />
                ) : null}
                <div className="absolute inset-0 bg-gradient-to-t from-bg via-bg/40 to-transparent" />

                <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 p-6">
                  <button
                    type="button"
                    disabled={playBusy}
                    onClick={() => void onPlay(episode)}
                    className="flex size-16 items-center justify-center rounded-full bg-accent text-accent-fg shadow-lg transition hover:opacity-90 disabled:opacity-50"
                    aria-label={`Play episode ${episode}`}
                  >
                    <svg width="28" height="28" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                      <path d="M8 5v14l11-7z" />
                    </svg>
                  </button>
                  <div className="text-center">
                    <div className="text-[11px] uppercase tracking-wide text-text-muted">
                      You are watching
                    </div>
                    <div className="text-lg font-semibold text-text">Episode {episode}</div>
                  </div>
                </div>

                <div className="absolute inset-x-0 bottom-0 px-3 pb-3">
                  <div className="h-1 overflow-hidden rounded-full bg-white/15">
                    <div
                      className="h-full rounded-full bg-accent"
                      style={{
                        width:
                          totalEps && totalEps > 0
                            ? `${Math.min(100, (watched / totalEps) * 100)}%`
                            : "0%",
                      }}
                    />
                  </div>
                  <div className="mt-1.5 flex items-center justify-between text-[11px] text-text-muted">
                    <span>
                      List progress {watched}
                      {totalEps != null ? ` / ${totalEps}` : ""}
                    </span>
                    {playMsg ? <span className="text-text-secondary">{playMsg}</span> : null}
                  </div>
                </div>
              </>
            )}
            {embed && playMsg ? (
              <div className="pointer-events-none absolute left-2 top-2 rounded bg-bg/70 px-2 py-1 text-[11px] text-text-secondary backdrop-blur-sm">
                {playMsg}
              </div>
            ) : null}
          </div>

          {error ? (
            <p className="mx-4 mt-3 rounded-md border border-error/40 bg-error/10 px-3 py-2 text-sm text-error" role="alert">
              {error}
            </p>
          ) : null}

          {/* Controls strip */}
          <div className="space-y-3 border-b border-border px-4 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={playBusy}
                onClick={() => void onPlay(episode)}
                className="toki-btn-primary h-9 px-5"
              >
                {playBusy ? "…" : playing ? "Replay" : "Play"}
              </button>
              {playing || embed ? (
                <button type="button" onClick={() => void onStop()} className="toki-btn h-9">
                  Stop
                </button>
              ) : null}
              <button
                type="button"
                disabled={playBusy}
                onClick={() => void onPlayExternal(episode)}
                className="toki-btn h-9"
                title="Open system mpv window"
              >
                Open in mpv
              </button>
              <button type="button" disabled={busy} onClick={() => void onMarkWatched()} className="toki-btn h-9">
                Mark ep {episode} watched
              </button>
              <button
                type="button"
                disabled={busy || watched <= 0}
                onClick={() => void setProgressTo(Math.max(0, watched - 1))}
                className="toki-btn h-9"
              >
                −1
              </button>
              <button
                type="button"
                onClick={() => setMatchOpen((v) => !v)}
                className={cn("toki-btn h-9 text-[11px]", matchOpen && "bg-surface-active text-text")}
              >
                Match
              </button>
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <span className="text-[11px] text-text-muted">Quality</span>
              <div className="flex overflow-hidden rounded-md ring-1 ring-border" role="group">
                {QUALITIES.map((q) => (
                  <button
                    key={q.value}
                    type="button"
                    onClick={() => setQuality(q.value)}
                    className={cn(
                      "h-8 px-2.5 text-[11px] font-semibold transition-colors",
                      quality === q.value
                        ? "bg-accent text-accent-fg"
                        : "bg-surface text-text-muted hover:bg-surface-hover hover:text-text",
                    )}
                  >
                    {q.label}
                  </button>
                ))}
              </div>
            </div>

            {matchOpen ? (
              <div className="grid gap-2 rounded-md bg-surface p-3 ring-1 ring-border sm:grid-cols-[1fr_4.5rem]">
                <label className="space-y-1">
                  <span className="toki-label">ani-cli query</span>
                  <input
                    value={queryDraft}
                    onChange={(e) => setQueryDraft(e.target.value)}
                    className="toki-field h-8 py-0"
                    spellCheck={false}
                  />
                </label>
                <label className="space-y-1">
                  <span className="toki-label">#</span>
                  <input
                    type="number"
                    min={1}
                    value={selectNth}
                    onChange={(e) => setSelectNth(Math.max(1, Number(e.target.value) || 1))}
                    className="toki-field-sm h-8 w-full py-0"
                  />
                </label>
              </div>
            ) : null}

            {/* Next airing */}
            {nextAir?.episode != null ? (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md bg-surface px-3 py-2.5 ring-1 ring-border">
                <div className="text-[12px] text-text-secondary">
                  Next episode{" "}
                  <span className="font-semibold text-text">{nextAir.episode}</span>
                  {nextAirDate ? (
                    <>
                      {" "}
                      expected <span className="text-text">{nextAirDate}</span>
                    </>
                  ) : null}
                </div>
                {countdown ? (
                  <div className="text-[12px] font-medium tabular-nums text-accent">{countdown}</div>
                ) : null}
              </div>
            ) : null}
          </div>

          {/* List status + score + notes (compact under stage) */}
          <div className="space-y-3 p-4">
            <div>
              <div className="toki-section-title mb-2">Your list</div>
              <div className="flex flex-wrap gap-1">
                {STATUSES.map((s) => (
                  <button
                    key={s}
                    type="button"
                    disabled={busy}
                    onClick={() => void saveStatus(s)}
                    className={cn(
                      "rounded-md px-2.5 py-1 text-[11px] font-medium disabled:opacity-50",
                      entry?.status === s
                        ? "bg-accent/15 text-accent"
                        : "bg-surface text-text-secondary ring-1 ring-border hover:bg-surface-hover",
                    )}
                  >
                    {statusLabel(s)}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[11px] text-text-muted">Score</span>
              <input
                type="number"
                min={0}
                max={100}
                placeholder="—"
                value={scoreValue}
                onChange={(e) => setScoreDraft(e.target.value)}
                className="toki-field-sm h-8 w-16 py-0"
              />
              <span className="text-[11px] text-text-muted">/ 100</span>
              <button type="button" disabled={busy} onClick={() => void saveScore()} className="toki-btn h-8">
                Save
              </button>
              {entry ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void onDelete()}
                  className="ml-auto text-[11px] text-error/80 hover:text-error hover:underline"
                >
                  Remove
                </button>
              ) : null}
            </div>

            <div>
              <div className="mb-1 flex justify-between">
                <span className="toki-section-title">Notes</span>
                <span className="text-[10px] text-text-muted">private</span>
              </div>
              <textarea
                value={notesValue}
                onChange={(e) => setNotesDraft(e.target.value)}
                rows={2}
                placeholder="Notes…"
                className="toki-field min-h-[3.5rem] resize-y py-2"
              />
              <button type="button" disabled={busy} onClick={() => void saveNotes()} className="toki-btn mt-2 h-8">
                Save notes
              </button>
            </div>

            {/* Mobile-only meta */}
            <div className="space-y-2 border-t border-border pt-3 lg:hidden">
              <h2 className="text-sm font-semibold text-text">{mediaDisplayTitle(media)}</h2>
              {synopsis ? (
                <p className="line-clamp-4 text-[12px] text-text-secondary">{synopsis}</p>
              ) : null}
            </div>
          </div>
        </section>

        {/* ── RIGHT: episodes ── */}
        <aside className="flex min-h-0 flex-col border-t border-border bg-nav/30 xl:border-l xl:border-t-0">
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-3 py-2.5">
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-semibold text-text">Episodes</h2>
              <span className="rounded-full bg-surface px-1.5 py-0.5 text-[11px] tabular-nums text-text-muted ring-1 ring-border">
                {totalEps ?? episodes.length}
              </span>
            </div>
          </div>
          <div className="shrink-0 border-b border-border p-2">
            <input
              value={epFilter}
              onChange={(e) => setEpFilter(e.target.value)}
              placeholder="Search episodes…"
              className="toki-field h-8 py-0 text-[12px]"
            />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            <ul className="space-y-1">
              {filteredEps.map((ep) => {
                const isWatched = ep <= watched;
                const isCurrent = ep === episode;
                const isReleased = ep <= maxReleased;
                return (
                  <li key={ep}>
                    <button
                      type="button"
                      onClick={() => setEpisode(ep)}
                      onDoubleClick={() => {
                        if (isReleased) void onPlay(ep);
                      }}
                      className={cn(
                        "flex w-full items-center gap-2.5 rounded-md px-2 py-2 text-left transition-colors",
                        isCurrent
                          ? "bg-accent/12 ring-1 ring-accent/30"
                          : "hover:bg-surface-hover",
                        !isReleased && "opacity-55",
                      )}
                    >
                      <div
                        className={cn(
                          "flex size-9 shrink-0 items-center justify-center rounded bg-surface text-[11px] font-semibold tabular-nums ring-1 ring-border",
                          isCurrent && "bg-accent/20 text-accent ring-accent/40",
                          isWatched && !isCurrent && "text-text-muted",
                        )}
                      >
                        {ep}
                      </div>
                      <div className="min-w-0 flex-1">
                        <div
                          className={cn(
                            "truncate text-[13px] font-medium",
                            isCurrent ? "text-accent" : "text-text",
                          )}
                        >
                          Episode {ep}
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5 text-[10px]">
                          {!isReleased ? (
                            <span className="text-warning">Not out yet</span>
                          ) : isWatched ? (
                            <span className="text-success">Watched</span>
                          ) : (
                            <span className="text-text-muted">Unwatched</span>
                          )}
                          {isCurrent ? <span className="text-accent">· Selected</span> : null}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={!isReleased}
                        className="shrink-0 rounded p-1.5 text-text-muted hover:bg-surface-active hover:text-accent disabled:opacity-30"
                        aria-label={isReleased ? `Play episode ${ep}` : `Episode ${ep} not released`}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (isReleased) void onPlay(ep);
                        }}
                      >
                        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden>
                          <path d="M8 5v14l11-7z" />
                        </svg>
                      </button>
                    </button>
                  </li>
                );
              })}
            </ul>
            <p className="px-2 py-3 text-[10px] text-text-muted">
              Click to select · double-click or ▶ to play
            </p>
          </div>
        </aside>
      </div>
    </div>
  );
}
