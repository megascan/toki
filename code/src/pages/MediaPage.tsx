import { useEffect, useMemo, useRef, useState } from "react";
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
  getPlayerSettings,
  getTitleMap,
  playerGetDuration,
  playerGetTimePos,
  playerPlay,
  playerPlayEmbedded,
  playerResolveWithFallback,
  playerSessionActive,
  playerStop,
  setTitleMap,
  providerMaxFromError,
} from "@/lib/player/api";
import { useSkipTimes } from "@/lib/player/aniskip";
import { episodeTitleFor } from "@/lib/player/matching";
import {
  END_MARGIN_SECS,
  formatClock,
  getResume,
  resumePointFor,
  useResume,
  useSetResume,
  type ResumePoint,
} from "@/lib/player/resume";
import { EmbeddedPlayer } from "@/components/EmbeddedPlayer";
import { PlaybackMenu } from "@/components/PlaybackMenu";
import { Check, ExternalLink, Loader2, Play, Plus, RotateCcw, SkipForward, Square, X } from "lucide-react";
import { usePrefs } from "@/lib/prefs";
import { inRemote } from "@/lib/remote";
import { SectionHeading } from "@/components/Shelf";
import { EpisodeGrid } from "@/components/show/EpisodeGrid";
import { ListCard } from "@/components/show/ListCard";
import { CastShelf, DetailsCard, RecommendedShelf, RelatedShelf, SourceCard } from "@/components/show/ShowExtras";
import { ShowHero } from "@/components/show/ShowHero";
import { useAuth } from "@/lib/auth-context";
import { toast } from "@/lib/toast";

/** Episodes of the show's direct anime prequel, for matching a provider listing that merges both. */
function prequelEpisodes(media: { relations?: { edges: Array<{ relationType: string | null; node: { type?: string | null; episodes?: number | null } | null }> } | null }) {
  const edge = media.relations?.edges.find((e) => e.relationType === "PREQUEL" && e.node?.type === "ANIME");
  return edge?.node?.episodes ?? null;
}

/** mpv opens on the computer running Toki — no use from a paired phone. */
const canUseMpv = !inRemote();
/** mpv can't push its position, so it's asked this often. */
const MPV_POLL_MS = 15_000;

export function MediaPage() {
  const { id } = useParams({ from: "/authed/media/$id" });
  const mediaId = Number(id);
  const mediaQuery = useMedia(mediaId);
  const entryQuery = useEntryForMedia(mediaId);
  const save = useSaveListEntry();
  const remove = useDeleteListEntry();
  const [error, setError] = useState<string | null>(null);
  const [playMsg, setPlayMsg] = useState<string | null>(null);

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
    episode: number;
    /** Resume point after a quality/audio switch. */
    startAt?: number;
    /** What the provider served ("1080"), for "Best · 1080p". */
    qualityLabel?: string;
    /** Actual audio (dub requests can fall back to sub). */
    dub: boolean;
  } | null>(null);
  const [matchOpen, setMatchOpen] = useState(false);
  const [providerMaxEp, setProviderMaxEp] = useState<number | null>(null);
  const [skipIntro, setSkipIntro] = useState(false);
  const prefs = usePrefs();
  /** Per-show audio override from the title map; undefined = follow Settings. */
  const [dubOverride, setDubOverride] = useState<boolean | undefined>();
  const dub = dubOverride ?? prefs.audio === "dub";
  const [aniCliPath, setAniCliPath] = useState<string | undefined>();
  /** Episode open in the external mpv window (its position is polled for resume). */
  const [mpvEpisode, setMpvEpisode] = useState<number | null>(null);
  /** Where you stopped mid-episode — shared with your other devices. */
  const resume = useResume(mediaId).data ?? null;
  const saveResume = useSetResume();
  const resumeRef = useRef<ResumePoint | null>(resume);
  resumeRef.current = resume;
  /** Monotonic token so overlapping onPlay/onPlayExternal/onStop calls cancel stale completions. */
  const playReqId = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const isCurrentPlay = (reqId: number) => mountedRef.current && playReqId.current === reqId;

  const media = mediaQuery.data;
  const entry = entryQuery.data;
  const skipTimes = useSkipTimes(media?.idMal, embed?.episode ?? null).data;
  const scoreFormat = useAuth().viewer?.mediaListOptions?.scoreFormat;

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

  useEffect(() => {
    if (!media) return;
    let cancelled = false;
    void (async () => {
      const [map, point] = await Promise.all([getTitleMap(media.id), getResume(media.id)]);
      if (cancelled) return;
      if (map) {
        setQueryDraft(map.aniCliQuery);
        setSelectNth(map.aniCliSelectNth ?? 1);
        if (map.preferredQuality) setQuality(map.preferredQuality);
        setSkipIntro(Boolean(map.skipIntro));
        setDubOverride(map.dub);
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
      // Mid-way through the next episode (maybe on another device)? Start there.
      const start = point && point.episode >= next && point.episode <= cap ? point.episode : next;
      setEpisode(Math.min(start, Math.max(1, cap)));
    })();
    return () => {
      cancelled = true;
    };
  }, [media, entry?.progress]);

  useEffect(() => {
    void getPlayerSettings().then((s) => setAniCliPath(s.aniCliPath));
  }, []);

  useEffect(() => {
    const t = window.setInterval(() => {
      void playerSessionActive().then(setPlaying);
    }, 2000);
    return () => window.clearInterval(t);
  }, []);

  // External mpv can't report in, so ask it where it is now and then.
  useEffect(() => {
    if (mpvEpisode == null || embed) return;
    let cancelled = false;
    const t = window.setInterval(() => {
      void (async () => {
        const active = await playerSessionActive();
        if (cancelled) return;
        if (!active) {
          window.clearInterval(t);
          setMpvEpisode(null);
          setPlaying(false);
          return;
        }
        const [at, dur] = await Promise.all([playerGetTimePos(), playerGetDuration()]);
        if (cancelled) return;
        if (at != null) onPosition(mpvEpisode, at, dur ?? 0);
      })();
    }, MPV_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- onPosition only reads refs
  }, [mpvEpisode, embed]);

  /** A player says where it is: remember it, or forget it once the episode is basically over. */
  function onPosition(ep: number, at: number, duration: number) {
    if (duration > 0 && at > duration - END_MARGIN_SECS) {
      if (resumeRef.current?.episode === ep) void saveResume(mediaId, null).catch(() => undefined);
      return;
    }
    const point = resumePointFor(ep, at, duration);
    if (point) void saveResume(mediaId, point).catch(() => undefined);
  }

  /** Saved position for `ep`, if that's the episode you stopped in. */
  function resumeAtFor(ep: number): number | undefined {
    const r = resumeRef.current;
    return r && r.episode === ep ? r.at : undefined;
  }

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
    // Watching something you planned (or hadn't listed) moves it to Watching —
    // on an actual progress mark, never on Play alone.
    const startedWatching = next > 0 && (!entry || entry.status === "PLANNING");
    try {
      await save.mutateAsync({
        id: entry?.id,
        mediaId,
        progress: next,
        status: completed
          ? "COMPLETED"
          : startedWatching
            ? "CURRENT"
            : (entry?.status ?? "CURRENT"),
        score: entry?.score,
        notes: entry?.notes,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Save failed");
      throw e;
    }
  }

  async function saveScore(score: number) {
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
    } catch (e) {
      setError(e instanceof Error ? e.message : "Save failed");
    }
  }

  async function saveNotes(notes: string) {
    setError(null);
    try {
      await save.mutateAsync({
        id: entry?.id,
        mediaId,
        notes,
        status: entry?.status ?? "PLANNING",
        progress: entry?.progress,
        score: entry?.score,
      });
      toast("Notes saved.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Save failed");
    }
  }

  async function onDelete() {
    if (!entry) return;
    setError(null);
    const snapshot = { mediaId, status: entry.status, progress: entry.progress, score: entry.score, notes: entry.notes };
    try {
      await remove.mutateAsync(entry.id);
      toast(`Removed ${media ? mediaDisplayTitle(media) : "it"} from your list.`, {
        action: { label: "Undo", run: () => void save.mutateAsync(snapshot) },
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Delete failed");
    }
  }

  /** `opts` overrides state that was just changed (setState hasn't landed yet). */
  async function onPlay(
    ep = episode,
    opts: { quality?: string; dub?: boolean; resumeAt?: number; fromStart?: boolean } = {},
  ) {
    const startAt = opts.resumeAt ?? (opts.fromStart ? undefined : resumeAtFor(ep));
    const useQuality = opts.quality ?? quality;
    const useDub = opts.dub ?? dub;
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
    const reqId = ++playReqId.current;
    setPlayBusy(true);
    try {
      setPlayMsg(opts.resumeAt != null ? "Switching stream…" : "Resolving stream…");
      if (opts.fromStart && resumeRef.current?.episode === ep) void saveResume(mediaId, null).catch(() => undefined);
      const { resolved, fellBackToSub } = await resolveWithAudio(useDub, {
        primaryQuery: q,
        title: media
          ? {
              ...media.title,
              synonyms: media.synonyms,
              format: media.format,
              year: media.seasonYear ?? media.startDate?.year,
              episodes: media.episodes,
              start: media.startDate,
              status: media.status,
              episodeTitle: episodeTitleFor(media.streamingEpisodes, ep),
              prequelEpisodes: prequelEpisodes(media),
              anilistId: media.id,
            }
          : undefined,
        episode: ep,
        quality: useQuality,
        selectNth: selectNth > 0 ? selectNth : undefined,
        aniCliPath,
        // ani-skip only produces mpv flags; the in-app player asks AniSkip directly.
        skip: false,
        onAttempt: (msg) => {
          if (isCurrentPlay(reqId)) setPlayMsg(msg);
        },
      });
      if (!isCurrentPlay(reqId)) return;
      const usedQ = resolved.usedQuery ?? q;
      const usedS = resolved.usedSelectNth ?? (selectNth > 0 ? selectNth : 1);
      setQueryDraft(usedQ);
      setSelectNth(usedS);
      await setTitleMap({
        anilistMediaId: mediaId,
        aniCliQuery: usedQ,
        aniCliSelectNth: usedS,
        preferredQuality: useQuality,
        skipIntro,
        dub: "dub" in opts ? dubOverrideFor(useDub) : dubOverride,
      });
      if (!isCurrentPlay(reqId)) return;
      const title = media ? `${mediaDisplayTitle(media)} · ep ${ep}` : `Episode ${ep}`;
      setPlayMsg(
        resolved.qualityLabel
          ? `${resolved.qualityLabel} · starting in-app…`
          : "Starting in-app player…",
      );
      const session = await playerPlayEmbedded({
        url: resolved.url,
        subtitleUrl: resolved.subtitleUrl,
        audioUrl: resolved.audioUrl,
        referrer: resolved.referrer,
        title,
      });
      if (!isCurrentPlay(reqId)) {
        void playerStop();
        return;
      }
      setEmbed({
        playlistUrl: session.playlistUrl,
        subtitleUrl: session.subtitleUrl,
        title,
        episode: ep,
        startAt,
        qualityLabel: resolved.qualityLabel ?? undefined,
        dub: useDub && !fellBackToSub,
      });
      setPlaying(true);
      const matched = resolved.matchedTitle
        ? ` · matched “${resolved.matchedTitle.replace(/\s+Episode\s+\d+.*/i, "")}”`
        : "";
      setPlayMsg(`Playing in-app${matched}${fellBackToSub ? " · no dub found, playing sub" : ""}`);
    } catch (e) {
      if (!isCurrentPlay(reqId)) return;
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
      if (isCurrentPlay(reqId)) setPlayBusy(false);
    }
  }

  async function onStop() {
    playReqId.current += 1;
    setPlayBusy(false);
    if (mpvEpisode != null && !embed) {
      // Last word from mpv before it goes.
      const [at, dur] = await Promise.all([playerGetTimePos(), playerGetDuration()]);
      if (!mountedRef.current) return;
      if (at != null) onPosition(mpvEpisode, at, dur ?? 0);
    }
    await playerStop();
    if (!mountedRef.current) return;
    setEmbed(null);
    setMpvEpisode(null);
    setPlaying(false);
    setPlayMsg("Stopped");
  }

  /** Same resolve path, system mpv window (fallback). */
  async function onPlayExternal(ep = episode, at?: number) {
    const start = at ?? resumeAtFor(ep);
    setError(null);
    setPlayMsg(null);
    setEpisode(ep);
    const q = queryDraft.trim();
    if (!q) {
      setError("Set an ani-cli search query (Match) first.");
      setMatchOpen(true);
      return;
    }
    const reqId = ++playReqId.current;
    setPlayBusy(true);
    try {
      setPlayMsg("Resolving for mpv…");
      const { resolved, fellBackToSub } = await resolveWithAudio(dub, {
        primaryQuery: q,
        title: media
          ? {
              ...media.title,
              synonyms: media.synonyms,
              format: media.format,
              year: media.seasonYear ?? media.startDate?.year,
              episodes: media.episodes,
              start: media.startDate,
              status: media.status,
              episodeTitle: episodeTitleFor(media.streamingEpisodes, ep),
              prequelEpisodes: prequelEpisodes(media),
              anilistId: media.id,
            }
          : undefined,
        episode: ep,
        quality,
        selectNth: selectNth > 0 ? selectNth : undefined,
        aniCliPath,
        skip: skipIntro,
        onAttempt: (msg) => {
          if (isCurrentPlay(reqId)) setPlayMsg(msg);
        },
      });
      if (!isCurrentPlay(reqId)) return;
      setEmbed(null);
      await playerStop();
      if (!isCurrentPlay(reqId)) return;
      await playerPlay({
        url: resolved.url,
        subtitleUrl: resolved.subtitleUrl,
        audioUrl: resolved.audioUrl,
        referrer: resolved.referrer,
        title: media ? `${mediaDisplayTitle(media)} · ep ${ep}` : `Episode ${ep}`,
        mpvExtraArgs: [...resolved.mpvExtraArgs, dub ? "--alang=en,eng" : "--alang=ja,jpn"],
        start,
      });
      if (!isCurrentPlay(reqId)) {
        void playerStop();
        return;
      }
      setPlaying(true);
      setMpvEpisode(ep);
      const skipNote = !skipIntro
        ? ""
        : resolved.skipApplied
          ? " · OP/ED skip on"
          : " · skip unavailable (install ani-skip)";
      setPlayMsg(
        `Playing in mpv (external window)${skipNote}${fellBackToSub ? " · no dub found, playing sub" : ""}`,
      );
    } catch (e) {
      if (!isCurrentPlay(reqId)) return;
      setPlayMsg(null);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (isCurrentPlay(reqId)) setPlayBusy(false);
    }
  }


  /**
   * Resolve in the chosen audio. Many shows have no dub, or the dub lags the
   * sub by a few episodes (an episode-range error on the dub listing) — rather
   * than failing, fall back to sub.
   */
  async function resolveWithAudio(
    wantDub: boolean,
    input: Parameters<typeof playerResolveWithFallback>[0],
  ) {
    try {
      return { resolved: await playerResolveWithFallback({ ...input, dub: wantDub }), fellBackToSub: false };
    } catch (e) {
      if (!wantDub) throw e;
      input.onAttempt?.("No dub found — trying sub…");
      return { resolved: await playerResolveWithFallback({ ...input, dub: false }), fellBackToSub: true };
    }
  }

  /** Persist this show's player settings (the title map is replaced wholesale). */
  async function saveShowSettings(patch: { skipIntro?: boolean; dub?: boolean; quality?: string }) {
    const q = queryDraft.trim();
    if (!q) return;
    await setTitleMap({
      anilistMediaId: mediaId,
      aniCliQuery: q,
      aniCliSelectNth: selectNth > 0 ? selectNth : 1,
      preferredQuality: patch.quality ?? quality,
      skipIntro: patch.skipIntro ?? skipIntro,
      dub: "dub" in patch ? patch.dub : dubOverride,
    });
  }

  async function onToggleSkip(next: boolean) {
    setSkipIntro(next);
    await saveShowSettings({ skipIntro: next });
  }

  /** Matching the global default clears the override, so the show follows Settings again. */
  function dubOverrideFor(nextDub: boolean): boolean | undefined {
    return nextDub === (prefs.audio === "dub") ? undefined : nextDub;
  }

  /** From the player menus. `at` = resume position when a stream is playing. */
  async function onQualityChange(q: string, at?: number) {
    setQuality(q);
    if (embed && at != null) await onPlay(embed.episode, { quality: q, resumeAt: at });
    else await saveShowSettings({ quality: q });
  }

  async function onAudioChange(nextDub: boolean, at?: number) {
    const override = dubOverrideFor(nextDub);
    setDubOverride(override);
    if (embed && at != null) await onPlay(embed.episode, { dub: nextDub, resumeAt: at });
    else await saveShowSettings({ dub: override });
  }

  /** From the player: never lowers progress when rewatching an earlier episode. */
  async function markPlayedWatched(ep: number) {
    if (ep > watched) await setProgressTo(ep);
    if (resumeRef.current?.episode === ep) await saveResume(mediaId, null);
    if (mountedRef.current) setPlayMsg(`Marked ep ${ep}`);
  }

  async function onPlayNext(ep: number) {
    try {
      await markPlayedWatched(ep);
    } catch {
      return;
    }
    await onPlay(ep + 1);
  }

  if (!Number.isFinite(mediaId) || mediaId <= 0) {
    return <p className="p-6 text-sm text-error">That isn't a valid show.</p>;
  }
  if (mediaQuery.isLoading) return <ShowSkeleton />;
  if (!media) {
    return (
      <div className="mx-auto max-w-md space-y-3 px-6 py-16 text-center">
        <h1 className="text-[22px] font-semibold text-text">Couldn't load this show</h1>
        <p className="text-sm text-text-secondary">AniList didn't answer. Check your connection and try again.</p>
        <Link to="/library" className="text-sm font-medium text-accent hover:underline">
          Back to your library
        </Link>
      </div>
    );
  }

  const busy = save.isPending || remove.isPending;
  const cover = media.coverImage.extraLarge ?? media.coverImage.large ?? media.coverImage.medium;
  const title = mediaDisplayTitle(media);
  const airing = new Map((media.airingSchedule?.nodes ?? []).map((n) => [n.episode, n.airingAt]));
  const nextAir = media.nextAiringEpisode;
  const rewatch = episode <= watched;
  const notOut = episode > maxReleased;
  const resumeAt = notOut ? undefined : resume?.episode === episode ? resume.at : undefined;
  const playLabel = notOut
    ? `Ep ${episode} isn't out yet`
    : resumeAt != null
      ? `Continue · Ep ${episode} from ${formatClock(resumeAt)}`
      : rewatch
      ? `Rewatch · Ep ${episode}`
      : watched > 0
        ? `Continue · Ep ${episode}`
        : `Play · Ep ${episode}`;

  const playActions = (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2.5">
        <button
          type="button"
          disabled={playBusy || notOut}
          onClick={() => void onPlay(episode)}
          className="inline-flex h-12 items-center gap-2 rounded-md bg-accent px-6 text-[15px] font-semibold text-accent-fg transition-[opacity,transform] duration-150 hover:opacity-90 active:scale-[0.98] disabled:opacity-60"
        >
          {playBusy ? <Loader2 className="size-5 animate-spin" aria-hidden /> : <Play className="size-5 fill-current" aria-hidden />}
          {playLabel}
        </button>
        {resumeAt != null ? (
          <button
            type="button"
            disabled={playBusy}
            onClick={() => void onPlay(episode, { fromStart: true })}
            className="toki-hit inline-flex items-center gap-1.5 px-1 text-[13px] font-medium text-text-secondary transition-colors hover:text-text disabled:opacity-50"
          >
            <RotateCcw className="size-3.5" aria-hidden />
            Start over
          </button>
        ) : null}
        {!entry ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void saveStatus("PLANNING")}
            className="inline-flex h-12 items-center gap-2 rounded-md border border-white/15 bg-bg/60 px-5 text-sm font-medium text-text transition-colors hover:bg-surface-hover disabled:opacity-60"
          >
            <Plus className="size-4" aria-hidden />
            Plan to Watch
          </button>
        ) : null}
        <PlaybackMenu
          variant="pill"
          disabled={playBusy}
          quality={quality}
          onQuality={(q) => void onQualityChange(q)}
          dub={dub}
          onDub={(d) => void onAudioChange(d)}
          autoSkip={skipIntro}
          onAutoSkip={(on) => void onToggleSkip(on)}
        />
        {canUseMpv ? (
          <button
            type="button"
            disabled={playBusy || notOut}
            onClick={() => void onPlayExternal(episode)}
            className="toki-hit inline-flex items-center gap-1.5 px-1 text-[13px] font-medium text-text-secondary transition-colors hover:text-text disabled:opacity-50"
          >
            <ExternalLink className="size-3.5" aria-hidden />
            Open in mpv
          </button>
        ) : null}
        {playing && !embed ? (
          <button
            type="button"
            onClick={() => void onStop()}
            className="toki-hit inline-flex items-center gap-1.5 px-1 text-[13px] font-medium text-text-secondary transition-colors hover:text-text"
          >
            <Square className="size-3.5 fill-current" aria-hidden />
            Stop mpv
          </button>
        ) : null}
      </div>
      {playMsg ? (
        <p className="text-[13px] text-text-secondary" role="status">
          {playMsg}
        </p>
      ) : null}
    </div>
  );

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg">
      {/* Watching: a theatre pinned above the page, sized to leave room for the rest. */}
      {embed ? (
        <div className="shrink-0 bg-black">
          <div className="relative mx-auto aspect-video w-full max-w-[calc(66svh*16/9)]">
            <EmbeddedPlayer
              playlistUrl={embed.playlistUrl}
              subtitleUrl={embed.subtitleUrl}
              title={embed.title}
              notice={playMsg}
              skipTimes={skipTimes}
              startAt={embed.startAt}
              artwork={cover}
              settings={{
                quality,
                qualityLabel: embed.qualityLabel,
                onQuality: (q, at) => void onQualityChange(q, at),
                dub: embed.dub,
                onDub: (d, at) => void onAudioChange(d, at),
                autoSkip: skipIntro,
                onAutoSkip: (on) => void onToggleSkip(on),
              }}
              onOpenExternal={canUseMpv ? (at) => void onPlayExternal(embed.episode, at) : undefined}
              onClose={() => void onStop()}
              nextLabel={embed.episode + 1 <= maxReleased ? `Episode ${embed.episode + 1}` : null}
              onNext={() => void onPlayNext(embed.episode)}
              onMarkWatched={() => markPlayedWatched(embed.episode)}
              onPosition={(at, dur) => onPosition(embed.episode, at, dur)}
              onError={(msg) => {
                // Ignore teardown/abort noise; keep real failures local + banner once.
                if (/aborted|interrupted/i.test(msg)) return;
                setError(msg);
              }}
              preferDub={dub}
              onDubTrack={() => {
                // The master had an English track even though no dub source was listed.
                setEmbed((e) => (e && !e.dub ? { ...e, dub: true } : e));
                setPlayMsg((m) => m?.replace(" · no dub found, playing sub", "") ?? m);
              }}
              className="absolute inset-0"
            />
          </div>
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {embed ? (
          <NowPlaying
            title={title}
            episode={embed.episode}
            totalEps={totalEps}
            watched={watched}
            busy={busy || playBusy}
            hasNext={embed.episode + 1 <= maxReleased}
            message={playMsg}
            onMarkWatched={() => void markPlayedWatched(embed.episode).catch(() => undefined)}
            onNext={() => void onPlayNext(embed.episode)}
            onClose={() => void onStop()}
          />
        ) : (
          <ShowHero media={media} actions={playActions} />
        )}

        <div className="mx-auto grid w-full max-w-[1440px] gap-8 px-6 pb-12 pt-6 @5xl:grid-cols-[minmax(0,1fr)_340px] @5xl:px-8">
          <div className="min-w-0 space-y-10">
            {error ? (
              <p className="rounded-md border border-error/40 bg-error/10 px-3 py-2 text-sm text-error" role="alert">
                {error}
              </p>
            ) : null}

            <section className="space-y-3" aria-labelledby="episodes-title">
              <SectionHeading
                id="episodes-title"
                title="Episodes"
                count={totalEps ?? episodes.length}
                subtitle={[
                  watched ? `${watched} watched` : "Not started",
                  nextAir?.episode != null && nextAir.airingAt
                    ? `Ep ${nextAir.episode} airs ${new Date(nextAir.airingAt * 1000).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })}`
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              />
              <EpisodeGrid
                episodes={episodes}
                watched={watched}
                selected={episode}
                playing={embed?.episode ?? null}
                maxReleased={maxReleased}
                airing={airing}
                busyEpisode={playBusy ? episode : null}
                onPlay={(ep) => void onPlay(ep)}
              />
            </section>

            <CastShelf media={media} />
            <RelatedShelf media={media} />
            <RecommendedShelf media={media} />
          </div>

          <aside className="space-y-4 @5xl:sticky @5xl:top-6 @5xl:self-start">
            <ListCard
              entry={entry}
              totalEps={totalEps}
              scoreFormat={scoreFormat}
              busy={busy}
              onStatus={(st) => void saveStatus(st)}
              onProgress={(n) => void setProgressTo(n).catch(() => undefined)}
              onScore={(n) => void saveScore(n)}
              onNotes={(t) => void saveNotes(t)}
              onRemove={() => void onDelete()}
            />
            <SourceCard
              query={queryDraft}
              selectNth={selectNth}
              open={matchOpen}
              onToggle={() => setMatchOpen((v) => !v)}
              onQuery={setQueryDraft}
              onNth={setSelectNth}
            />
            <DetailsCard media={media} />
          </aside>
        </div>
      </div>
    </div>
  );
}

/** Under the player while watching: what's on, and the next thing to do. */
function NowPlaying({
  title,
  episode,
  totalEps,
  watched,
  busy,
  hasNext,
  message,
  onMarkWatched,
  onNext,
  onClose,
}: {
  title: string;
  episode: number;
  totalEps: number | null;
  watched: number;
  busy: boolean;
  hasNext: boolean;
  message: string | null;
  onMarkWatched: () => void;
  onNext: () => void;
  onClose: () => void;
}) {
  return (
    <div className="border-b border-border">
      <div className="mx-auto flex w-full max-w-[1440px] flex-wrap items-center justify-between gap-4 px-6 py-4 @5xl:px-8">
        <div className="min-w-0">
          <div className="toki-section-title text-accent">Now playing</div>
          <h1 className="truncate text-xl font-bold tracking-tight text-text">{title}</h1>
          <p className="truncate text-[13px] text-text-secondary">
            Episode {episode}
            {totalEps ? ` of ${totalEps}` : ""}
            {message ? ` · ${message}` : ""}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {episode > watched ? (
            <button
              type="button"
              disabled={busy}
              onClick={onMarkWatched}
              className="inline-flex h-10 items-center gap-1.5 rounded-md border border-border bg-surface-hover px-4 text-sm font-medium text-text transition-colors hover:bg-surface-active disabled:opacity-60"
            >
              <Check className="size-4" aria-hidden />
              Mark ep {episode} watched
            </button>
          ) : (
            <span className="inline-flex h-10 items-center gap-1.5 px-2 text-sm text-success">
              <Check className="size-4" aria-hidden />
              Watched
            </span>
          )}
          {hasNext ? (
            <button
              type="button"
              disabled={busy}
              onClick={onNext}
              className="inline-flex h-10 items-center gap-1.5 rounded-md bg-accent px-4 text-sm font-semibold text-accent-fg transition-opacity hover:opacity-90 disabled:opacity-60"
            >
              Next · Ep {episode + 1}
              <SkipForward className="size-4" aria-hidden />
            </button>
          ) : null}
          <button
            type="button"
            onClick={onClose}
            className="inline-flex h-10 items-center gap-1.5 rounded-md px-3 text-sm font-medium text-text-secondary transition-colors hover:bg-surface-hover hover:text-text"
          >
            <X className="size-4" aria-hidden />
            Close player
          </button>
        </div>
      </div>
    </div>
  );
}

function ShowSkeleton() {
  return (
    <div className="min-h-0 flex-1 overflow-y-auto" aria-hidden>
      <div className="bg-surface/40">
        <div className="mx-auto flex w-full max-w-[1440px] gap-8 px-6 pb-8 pt-14 @5xl:px-8">
          <div className="hidden aspect-[2/3] w-[230px] animate-pulse rounded-xl bg-surface @3xl:block" />
          <div className="flex flex-1 flex-col justify-end gap-3">
            <div className="h-4 w-24 animate-pulse rounded bg-surface" />
            <div className="h-10 w-2/3 animate-pulse rounded bg-surface" />
            <div className="h-4 w-1/2 animate-pulse rounded bg-surface" />
            <div className="h-16 w-full max-w-2xl animate-pulse rounded bg-surface" />
            <div className="h-12 w-52 animate-pulse rounded-md bg-surface" />
          </div>
        </div>
      </div>
      <div className="mx-auto grid w-full max-w-[1440px] gap-8 px-6 pt-6 @5xl:grid-cols-[minmax(0,1fr)_340px] @5xl:px-8">
        <div className="grid grid-cols-[repeat(auto-fill,minmax(128px,1fr))] gap-2">
          {Array.from({ length: 12 }, (_, i) => (
            <div key={i} className="h-[68px] animate-pulse rounded-lg bg-surface" />
          ))}
        </div>
        <div className="h-72 animate-pulse rounded-xl bg-surface" />
      </div>
    </div>
  );
}
