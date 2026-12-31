import {
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import Hls from "hls.js";
import {
  Captions,
  CaptionsOff,
  Check,
  ExternalLink,
  Loader2,
  Maximize,
  Minimize,
  Pause,
  PictureInPicture2,
  Play,
  RotateCcw,
  RotateCw,
  SkipForward,
  Volume1,
  Volume2,
  VolumeX,
  X,
} from "lucide-react";
import { pickSegments, type SkipKind, type SkipSegment, type SkipTime } from "@/lib/player/aniskip";
import { CODEC_HELP_EVENT } from "@/components/CodecSetupModal";
import { PlaybackMenu, type PlaybackSettings } from "@/components/PlaybackMenu";
import { webviewCanPlayStreams } from "@/lib/codecs";
import { TOUCH_QUERY, useMediaQuery } from "@/lib/media-query";
import { usePrefs } from "@/lib/prefs";
import { installPlatform } from "@/lib/remote";
import { inTauri } from "@/lib/secrets";
import { cn } from "@/lib/utils";

type Props = {
  playlistUrl: string;
  subtitleUrl?: string | null;
  title?: string;
  /** Secondary line under the title (match info, sub fallback, …). */
  notice?: string | null;
  /** AniSkip submissions for this episode (undefined = still loading); segments are picked once duration is known. */
  skipTimes?: SkipTime[];
  /** Resume position for a fresh stream (quality/audio switch). */
  startAt?: number;
  /**
   * Quality / audio / auto-skip. Quality and audio changes get the current
   * position so the new stream can resume there.
   */
  settings?: Omit<PlaybackSettings, "onQuality" | "onDub"> & {
    onQuality: (q: string, at: number) => void;
    onDub: (dub: boolean, at: number) => void;
  };
  /** Hand off to mpv at the current position. */
  onOpenExternal?: (at: number) => void;
  onClose?: () => void;
  /** Cover art for the OS media controls (lock screen, notification, MPRIS). */
  artwork?: string | null;
  /** Label for the up-next card, e.g. "Episode 5". Omit when there is no next episode. */
  nextLabel?: string | null;
  onNext?: () => void;
  onMarkWatched?: () => void | Promise<void>;
  onEnded?: () => void;
  /**
   * Where playback is, for resuming later (or on another device): every
   * ~10s while playing, on pause, when the page is hidden, and on close.
   */
  onPosition?: (at: number, duration: number) => void;
  onError?: (message: string) => void;
  /**
   * Sub/Dub preference, for streams that carry both as audio tracks (a
   * master playlist): picks English for dub, Japanese otherwise.
   */
  preferDub?: boolean;
  /** The stream turned out to have the preferred dub track after all. */
  onDubTrack?: () => void;
  className?: string;
};

function isAbortMessage(msg: string): boolean {
  const m = msg.toLowerCase();
  return (
    m.includes("the operation was aborted") ||
    m.includes("aborterror") ||
    m.includes("play() request was interrupted") ||
    m.includes("interrupted by a new load") ||
    m.includes("interrupted by a call to pause")
  );
}

/** Linux WebKitGTK decodes via GStreamer and ships without H.264/AAC by default. */
const CODEC_HINT =
  "This WebView can't decode H.264/AAC video yet. Install the codecs Toki suggests, then restart — or use Open in mpv.";

// Without caps, a decode or CDN failure makes hls.js recover → fail → recover forever.
const MAX_MEDIA_RECOVERIES = 2;
const MAX_NETWORK_RETRIES = 3;

const IDLE_MS = 2500;
/** Second tap within this window on the same side = double-tap seek. */
const DOUBLE_TAP_MS = 300;
const TAP_SEEK = 10;
/** How often a playing stream reports its position for resume. */
const POSITION_REPORT_MS = 10_000;
/** Narrower than this (phone portrait), the control row drops ±10s and shrinks overlays. */
const COMPACT_WIDTH = 520;
/** iOS/iPadOS: native HLS (AVFoundation) beats MSE — battery, AirPlay, native fullscreen and PiP. */
const PREFER_NATIVE_HLS = installPlatform() === "ios";

type PipVideo = HTMLVideoElement & {
  webkitSetPresentationMode?: (mode: "inline" | "picture-in-picture" | "fullscreen") => void;
  webkitPresentationMode?: string;
};
/** Without credits timestamps, offer up-next this close to the end. */
const UP_NEXT_TAIL = 60;
const VOLUME_KEY = "toki.player.volume";
const MUTED_KEY = "toki.player.muted";

const SKIP_LABEL: Record<SkipKind, string> = {
  intro: "Skip intro",
  credits: "Skip credits",
  recap: "Skip recap",
};
const SKIPPABLE_LABEL: Record<SkipKind, string> = {
  intro: "intro (skippable)",
  credits: "credits (skippable)",
  recap: "recap (skippable)",
};
const SKIPPED_LABEL: Record<SkipKind, string> = {
  intro: "Skipped intro",
  credits: "Skipped credits",
  recap: "Skipped recap",
};

export function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

export function findActiveSegment(segments: SkipSegment[], time: number): SkipSegment | null {
  return segments.find((s) => time >= s.start && time < s.end - 0.5) ?? null;
}

export function computeNearEnd(
  ended: boolean,
  time: number,
  duration: number,
  credits: SkipSegment | undefined,
): boolean {
  return ended || (credits ? time >= credits.start : duration > 300 && duration - time <= UP_NEXT_TAIL);
}

export function computeSeekPosition(
  clientX: number,
  rect: { left: number; width: number } | null,
  duration: number,
): { x: number; t: number } {
  if (!rect || rect.width <= 0 || duration <= 0) return { x: 0, t: 0 };
  const x = Math.max(0, Math.min(rect.width, clientX - rect.left));
  return { x, t: (x / rect.width) * duration };
}

export function computeBufferedEnd(buffered: TimeRanges | null | undefined, currentTime: number): number {
  if (!buffered) return 0;
  let end = 0;
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) <= currentTime + 0.5) end = Math.max(end, buffered.end(i));
  }
  return end;
}

function timelinePct(t: number, duration: number): string {
  return duration > 0 ? `${Math.min(100, Math.max(0, (t / duration) * 100))}%` : "0%";
}

const INITIAL_WIDTH_STYLE: CSSProperties = { width: "0%" };
const INITIAL_LEFT_STYLE: CSSProperties = { left: "0%" };
const INITIAL_HIDDEN_STYLE: CSSProperties = { display: "none" };

type TimelineHandle = {
  sync: (time?: number, durationOverride?: number) => void;
  reset: () => void;
};

function storedVolume(): number {
  const v = Number(localStorage.getItem(VOLUME_KEY));
  return Number.isFinite(v) && v >= 0 && v <= 1 && localStorage.getItem(VOLUME_KEY) != null ? v : 1;
}

function isTypingTarget(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  return t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName);
}

/**
 * In-app player: hls.js on a bare <video>, with Toki's own controls, AniSkip
 * skip buttons and an up-next card. Streams come from Toki's loopback proxy
 * (referrer injected).
 */
export function EmbeddedPlayer({
  playlistUrl,
  subtitleUrl,
  title,
  notice,
  skipTimes,
  startAt,
  settings,
  onOpenExternal,
  onClose,
  artwork,
  nextLabel,
  onNext,
  onMarkWatched,
  onEnded,
  onPosition,
  onError,
  preferDub,
  onDubTrack,
  className,
}: Props) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const timelineRef = useRef<TimelineHandle | null>(null);
  const timeTextRef = useRef<HTMLSpanElement | null>(null);
  const onEndedRef = useRef(onEnded);
  const onErrorRef = useRef(onError);
  const [ready, setReady] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const [paused, setPaused] = useState(true);
  const [ended, setEnded] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(storedVolume);
  const [muted, setMuted] = useState(() => localStorage.getItem(MUTED_KEY) === "1");
  const [rate, setRate] = useState(1);
  const [subsOn, setSubsOn] = useState(true);
  const [fullscreen, setFullscreen] = useState(false);
  const [active, setActive] = useState(true);
  const [menuOpen, setMenuOpen] = useState(false);
  const [scrubbing, setScrubbing] = useState(false);
  const [current, setCurrent] = useState<SkipSegment | null>(null);
  const [nearEnd, setNearEnd] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [upNextDismissed, setUpNextDismissed] = useState(false);
  const [marked, setMarked] = useState(false);
  const idleTimer = useRef<number | undefined>(undefined);
  const autoSkipped = useRef(new Set<string>());
  const autoSkip = settings?.autoSkip ?? false;
  const touchUI = useMediaQuery(TOUCH_QUERY);
  const [compact, setCompact] = useState(false);
  const [pip, setPip] = useState(false);
  const { pauseOnBlur } = usePrefs();
  const [seekFlash, setSeekFlash] = useState<{ side: "left" | "right"; amount: number; key: number } | null>(
    null,
  );
  const lastTap = useRef<{ t: number; zone: "left" | "center" | "right" } | null>(null);
  const tapTimer = useRef<number | undefined>(undefined);
  /** Mouse keeps click-to-pause; touch taps toggle the controls instead. */
  const lastPointer = useRef("mouse");
  /** Whether the controls were up when this tap started (pointerdown re-shows them). */
  const chromeAtDown = useRef(false);
  const onNextRef = useRef(onNext);
  useEffect(() => {
    onNextRef.current = onNext;
  }, [onNext]);
  // Read when a master playlist's levels / audio tracks arrive.
  const qualityRef = useRef(settings?.quality);
  const preferDubRef = useRef(preferDub);
  const onDubTrackRef = useRef(onDubTrack);
  useEffect(() => {
    qualityRef.current = settings?.quality;
    preferDubRef.current = preferDub;
    onDubTrackRef.current = onDubTrack;
  }, [settings?.quality, preferDub, onDubTrack]);
  // Read once per stream, when the pipeline starts (this effect runs before it).
  const startAtRef = useRef(startAt);
  useEffect(() => {
    startAtRef.current = startAt;
  }, [startAt]);

  // Keep latest callbacks without re-creating the media pipeline every render.
  useEffect(() => {
    onEndedRef.current = onEnded;
    onErrorRef.current = onError;
  }, [onEnded, onError]);

  // ── Media pipeline ────────────────────────────────────────────────────────
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !playlistUrl) return;

    let cancelled = false;
    setErr(null);
    setReady(false);
    setEnded(false);
    setDuration(0);
    setCurrent(null);
    setNearEnd(false);
    setScrubbing(false);
    setUpNextDismissed(false);
    setMarked(false);
    autoSkipped.current.clear();
    timelineRef.current?.reset();

    const reportError = (msg: string) => {
      if (cancelled || isAbortMessage(msg)) return;
      setErr(msg);
      onErrorRef.current?.(msg);
      // Re-open the install helper if they dismissed it at launch.
      if (msg === CODEC_HINT) window.dispatchEvent(new Event(CODEC_HELP_EVENT));
    };

    const onVidError = () => {
      // MediaError code 1 = MEDIA_ERR_ABORTED — ignore (cleanup / source swap).
      const code = video.error?.code;
      if (code === 1 /* MEDIA_ERR_ABORTED */) return;
      reportError("Playback failed (stream or codec).");
    };
    const onVidEnded = () => {
      if (!cancelled) onEndedRef.current?.();
    };

    video.addEventListener("error", onVidError);
    video.addEventListener("ended", onVidEnded);

    const start = () => {
      if (cancelled) return;
      setReady(true);
      void video.play().catch(() => {
        // Autoplay refusal or teardown abort — the play button covers both.
      });
    };

    let hls: Hls | null = null;

    const nativeHls = video.canPlayType("application/vnd.apple.mpegurl") !== "";
    const useHlsJs = Hls.isSupported() && !(PREFER_NATIVE_HLS && nativeHls);
    // Native HLS: currentTime set before metadata is dropped on iOS, so seek once it's known.
    const startNative = () => {
      if (startAtRef.current) video.currentTime = startAtRef.current;
      start();
    };

    if (useHlsJs && !webviewCanPlayStreams()) {
      reportError(CODEC_HINT);
    } else if (useHlsJs) {
      let mediaRecoveries = 0;
      let networkRetries = 0;
      hls = new Hls({
        enableWorker: true,
        startPosition: startAtRef.current ?? -1,
        lowLatencyMode: false,
        // Fewer aggressive retries that abort and re-fire errors.
        manifestLoadingMaxRetry: 2,
        levelLoadingMaxRetry: 2,
        fragLoadingMaxRetry: 3,
        xhrSetup(xhr) {
          xhr.withCredentials = false;
        },
      });
      hls.loadSource(playlistUrl);
      hls.attachMedia(video);
      hls.on(Hls.Events.MANIFEST_PARSED, start);

      // Master playlists (several qualities; audio as separate renditions):
      // keep the quality that was picked rather than hls.js's adaptive guess…
      hls.on(Hls.Events.MANIFEST_PARSED, (_e, data) => {
        if (!hls || data.levels.length < 2) return;
        const heights = data.levels.map((l) => l.height || 0);
        const want = Number(qualityRef.current);
        const idx = Number.isFinite(want) && want > 0
          ? heights.reduce((best, h, i) => (Math.abs(h - want) < Math.abs(heights[best] - want) ? i : best), 0)
          : heights.indexOf(Math.max(...heights));
        hls.currentLevel = idx;
      });
      // …and the audio language that matches Sub/Dub.
      hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, (_e, data) => {
        if (!hls || data.audioTracks.length < 2) return;
        const english = (t: { lang?: string; name: string }) => /^en/i.test(t.lang ?? "") || /english/i.test(t.name);
        const japanese = (t: { lang?: string; name: string }) => /^ja/i.test(t.lang ?? "") || /japanese/i.test(t.name);
        const i = data.audioTracks.findIndex(preferDubRef.current ? english : japanese);
        if (i < 0) return;
        if (hls.audioTrack !== i) hls.audioTrack = i;
        if (preferDubRef.current) onDubTrackRef.current?.();
      });

      hls.on(Hls.Events.ERROR, (_e, data) => {
        if (cancelled || !data.fatal) return;
        // Buffer/append aborts during destroy
        if (
          data.details === Hls.ErrorDetails.BUFFER_STALLED_ERROR ||
          String(data.details).toLowerCase().includes("abort")
        ) {
          return;
        }
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveries < MAX_MEDIA_RECOVERIES) {
          mediaRecoveries += 1;
          try {
            hls?.recoverMediaError();
            return;
          } catch {
            /* fall through to fatal */
          }
        } else if (
          data.type === Hls.ErrorTypes.NETWORK_ERROR &&
          networkRetries < MAX_NETWORK_RETRIES
        ) {
          networkRetries += 1;
          try {
            hls?.startLoad();
            return;
          } catch {
            /* fall through to fatal */
          }
        }
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          reportError(CODEC_HINT);
        } else if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          reportError("Network error loading stream (proxy/CDN). Try again or use Open in mpv.");
        } else {
          reportError(`HLS error: ${data.details}`);
        }
        try {
          hls?.destroy();
        } catch {
          /* ignore */
        }
      });
    } else if (nativeHls) {
      video.src = playlistUrl;
      video.addEventListener("loadedmetadata", startNative, { once: true });
    } else {
      reportError("HLS not supported in this WebView.");
    }

    return () => {
      cancelled = true;
      video.removeEventListener("error", onVidError);
      video.removeEventListener("ended", onVidEnded);
      video.removeEventListener("loadedmetadata", startNative);
      try {
        video.pause();
      } catch {
        /* ignore */
      }
      if (hls) {
        try {
          hls.destroy();
        } catch {
          /* ignore */
        }
      }
      // Detach without video.load() — load() aborts and spams "operation was aborted".
      try {
        video.removeAttribute("src");
        video.removeAttribute("srcObject");
      } catch {
        /* ignore */
      }
    };
  }, [playlistUrl]); // only re-init when the stream URL changes

  // ── Skip segments (discrete triggers) ─────────────────────────────────────
  // Rounded so timeupdate jitter in `duration` doesn't re-pick every tick.
  const roundedDuration = Math.round(duration);
  const segments = useMemo(
    () => pickSegments(skipTimes ?? [], roundedDuration),
    [skipTimes, roundedDuration],
  );
  const credits = useMemo(() => segments.find((s) => s.kind === "credits"), [segments]);

  const segmentsRef = useRef(segments);
  const creditsRef = useRef(credits);
  const endedRef = useRef(ended);
  const durationRef = useRef(duration);
  const currentRef = useRef<SkipSegment | null>(current);
  const nearEndRef = useRef(nearEnd);
  segmentsRef.current = segments;
  creditsRef.current = credits;
  endedRef.current = ended;
  durationRef.current = duration;
  currentRef.current = current;
  nearEndRef.current = nearEnd;

  const syncDiscreteTime = useCallback((t: number, d?: number) => {
    const dur = d ?? durationRef.current;
    const nextSeg = findActiveSegment(segmentsRef.current, t);
    const prevSeg = currentRef.current;
    if (
      prevSeg?.id !== nextSeg?.id ||
      prevSeg?.start !== nextSeg?.start ||
      prevSeg?.end !== nextSeg?.end
    ) {
      currentRef.current = nextSeg;
      setCurrent(nextSeg);
    }
    const nextNearEnd = computeNearEnd(endedRef.current, t, dur, creditsRef.current);
    if (nearEndRef.current !== nextNearEnd) {
      nearEndRef.current = nextNearEnd;
      setNearEnd(nextNearEnd);
    }
  }, []);

  useEffect(() => {
    syncDiscreteTime(videoRef.current?.currentTime ?? 0, duration);
  }, [segments, credits, duration, ended, syncDiscreteTime]);

  // ── Element state → React ─────────────────────────────────────────────────
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    v.volume = volume;
    v.muted = muted;
    const syncPaused = () => {
      setPaused(v.paused);
    };
    const syncDuration = () => {
      const nextDur = Number.isFinite(v.duration) ? v.duration : 0;
      durationRef.current = nextDur;
      setDuration(nextDur);
      setPaused(v.paused);
      setRate(v.playbackRate);
      syncDiscreteTime(v.currentTime, nextDur);
    };
    const syncRate = () => {
      setRate(v.playbackRate);
    };
    const onTimeOrSeek = () => {
      const nextDur = Number.isFinite(v.duration) ? v.duration : durationRef.current;
      syncDiscreteTime(v.currentTime, nextDur);
    };
    const onPlay = () => {
      endedRef.current = false;
      setEnded(false);
      syncPaused();
    };
    const onWaiting = () => setWaiting(true);
    const onPlaying = () => {
      setWaiting(false);
      syncPaused();
    };
    const onEnd = () => {
      endedRef.current = true;
      setEnded(true);
      setNearEnd(true);
      syncPaused();
    };
    // Lock screen / notification scrubber interpolates from these, so only discrete changes matter.
    const syncSession = () => {
      const ms = navigator.mediaSession;
      if (!ms) return;
      ms.playbackState = v.paused ? "paused" : "playing";
      try {
        if (Number.isFinite(v.duration) && v.duration > 0) {
          ms.setPositionState({
            duration: v.duration,
            position: Math.min(v.currentTime, v.duration),
            playbackRate: v.playbackRate,
          });
        }
      } catch {
        /* older engines without setPositionState */
      }
    };
    const onPipIn = () => setPip(true);
    const onPipOut = () => setPip(false);
    const onPresentation = () => setPip((v as PipVideo).webkitPresentationMode === "picture-in-picture");
    const events: [string, () => void][] = [
      ["play", onPlay],
      ["pause", syncPaused],
      ["timeupdate", onTimeOrSeek],
      ["durationchange", syncDuration],
      ["loadedmetadata", syncDuration],
      ["ratechange", syncRate],
      ["seeked", onTimeOrSeek],
      ["waiting", onWaiting],
      ["playing", onPlaying],
      ["canplay", onPlaying],
      ["ended", onEnd],
      ["play", syncSession],
      ["pause", syncSession],
      ["seeked", syncSession],
      ["ratechange", syncSession],
      ["durationchange", syncSession],
      ["enterpictureinpicture", onPipIn],
      ["leavepictureinpicture", onPipOut],
      ["webkitpresentationmodechanged", onPresentation],
    ];
    events.forEach(([e, fn]) => v.addEventListener(e, fn));
    return () => events.forEach(([e, fn]) => v.removeEventListener(e, fn));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- volume/mute are pushed in once here; later changes go through setVolumeTo/toggleMute
  }, [syncDiscreteTime]);

  // ── Position reports (resume) ─────────────────────────────────────────────
  const onPositionRef = useRef(onPosition);
  useEffect(() => {
    onPositionRef.current = onPosition;
  }, [onPosition]);
  // Last real position: by unmount the pipeline may already have reset the element.
  const knownPos = useRef<{ at: number; duration: number } | null>(null);
  useEffect(() => {
    // A new stream (next episode, quality switch) starts with nothing to report.
    knownPos.current = null;
  }, [playlistUrl]);
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    let last = 0;
    const note = () => {
      // Nothing to say while a stream is still loading (or after a switch resets it).
      if (Number.isFinite(v.duration) && v.duration > 0 && v.currentTime > 0) {
        knownPos.current = { at: v.currentTime, duration: v.duration };
      }
    };
    const report = () => {
      note();
      const known = knownPos.current;
      if (!known) return;
      last = Date.now();
      onPositionRef.current?.(known.at, known.duration);
    };
    const onTime = () => {
      note();
      if (!v.paused && Date.now() - last >= POSITION_REPORT_MS) report();
    };
    // Phones suspend a backgrounded tab without warning — save on the way out.
    const onHidden = () => {
      if (document.visibilityState === "hidden") report();
    };
    v.addEventListener("timeupdate", onTime);
    v.addEventListener("pause", report);
    v.addEventListener("seeked", report);
    document.addEventListener("visibilitychange", onHidden);
    window.addEventListener("pagehide", report);
    return () => {
      report();
      v.removeEventListener("timeupdate", onTime);
      v.removeEventListener("pause", report);
      v.removeEventListener("seeked", report);
      document.removeEventListener("visibilitychange", onHidden);
      window.removeEventListener("pagehide", report);
    };
  }, []);

  // Optional: pause when the window loses focus, resume on return — but only if
  // we were the ones who paused it. PiP is for watching elsewhere, so it's exempt.
  useEffect(() => {
    const v = videoRef.current;
    if (!pauseOnBlur || !v || pip) return;
    let autoPaused = false;
    const onBlur = () => {
      if (v.paused || v.ended) return;
      autoPaused = true;
      v.pause();
    };
    const onFocus = () => {
      if (!autoPaused || document.visibilityState === "hidden") return;
      autoPaused = false;
      void v.play().catch(() => undefined);
    };
    const onVisibility = () => (document.visibilityState === "hidden" ? onBlur() : onFocus());
    // The user pressing play while away (media keys) cancels the pending resume.
    const onPlay = () => {
      autoPaused = false;
    };
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    v.addEventListener("play", onPlay);
    return () => {
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
      v.removeEventListener("play", onPlay);
    };
  }, [pauseOnBlur, pip]);

  // ── Subtitles via <track> ─────────────────────────────────────────────────
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.querySelectorAll("track").forEach((t) => t.remove());
    if (!subtitleUrl) return;

    const track = document.createElement("track");
    track.kind = "subtitles";
    track.label = "Subtitles";
    track.srclang = "en";
    track.src = subtitleUrl;
    track.default = true;
    video.appendChild(track);
    return () => track.remove();
  }, [subtitleUrl, playlistUrl]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const apply = () => {
      const t = video.textTracks[0];
      if (t) t.mode = subsOn ? "showing" : "hidden";
    };
    apply();
    video.addEventListener("loadeddata", apply);
    video.textTracks.addEventListener("addtrack", apply);
    return () => {
      video.removeEventListener("loadeddata", apply);
      video.textTracks.removeEventListener("addtrack", apply);
    };
  }, [subsOn, subtitleUrl, playlistUrl]);

  // ── Seek & auto-skip ──────────────────────────────────────────────────────
  const seekTo = useCallback(
    (t: number) => {
      const v = videoRef.current;
      if (!v) return;
      const d = Number.isFinite(v.duration) ? v.duration : 0;
      const clamped = Math.max(0, d > 0 ? Math.min(t, d - 0.25) : t);
      v.currentTime = clamped;
      syncDiscreteTime(clamped, d);
      timelineRef.current?.sync(clamped, d);
    },
    [syncDiscreteTime],
  );

  const skip = useCallback(
    (s: SkipSegment) => {
      seekTo(s.end);
      setToast(SKIPPED_LABEL[s.kind]);
    },
    [seekTo],
  );

  useEffect(() => {
    if (!autoSkip || !current || paused || autoSkipped.current.has(current.id)) return;
    // Once per segment, so seeking back into an intro lets you rewatch it.
    autoSkipped.current.add(current.id);
    skip(current);
  }, [autoSkip, current, paused, skip]);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 1800);
    return () => window.clearTimeout(t);
  }, [toast]);

  // ── Controls ──────────────────────────────────────────────────────────────
  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v || !ready) return;
    if (v.paused || v.ended) void v.play().catch(() => undefined);
    else v.pause();
  }, [ready]);

  const setVolumeTo = useCallback((next: number) => {
    const v = videoRef.current;
    const clamped = Math.max(0, Math.min(1, next));
    setVolume(clamped);
    setMuted(clamped === 0);
    localStorage.setItem(VOLUME_KEY, String(clamped));
    localStorage.setItem(MUTED_KEY, clamped === 0 ? "1" : "0");
    if (v) {
      v.volume = clamped;
      v.muted = clamped === 0;
    }
  }, []);

  const toggleMute = useCallback(() => {
    // Unmuting at zero volume would stay silent.
    if (muted && volume === 0) {
      setVolumeTo(0.5);
      return;
    }
    const v = videoRef.current;
    if (v) v.muted = !muted;
    setMuted(!muted);
    localStorage.setItem(MUTED_KEY, muted ? "0" : "1");
  }, [muted, volume, setVolumeTo]);

  const setSpeed = useCallback((r: number) => {
    const v = videoRef.current;
    if (v) v.playbackRate = r;
    setRate(r);
  }, []);

  // Fullscreen = the player promoted to the browser's top layer (see the
  // effect below) + the OS window going fullscreen. Element fullscreen is
  // unreliable in WebKitGTK and would hide React overlays rendered outside the <video>.
  const setWindowFullscreen = useCallback(async (on: boolean) => {
    setFullscreen(on);
    try {
      if (inTauri()) {
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        await getCurrentWindow().setFullscreen(on);
      } else if (on && !document.documentElement.requestFullscreen) {
        // iPhone Safari has no element fullscreen; its native player is the only real one.
        const v = videoRef.current as (HTMLVideoElement & { webkitEnterFullscreen?: () => void }) | null;
        if (v?.webkitEnterFullscreen) {
          v.addEventListener("webkitendfullscreen", () => setFullscreen(false), { once: true });
          v.webkitEnterFullscreen();
        }
      } else if (on) {
        await document.documentElement.requestFullscreen();
        // Phones: watch sideways. Only allowed while fullscreen; desktop browsers reject it.
        const orientation = screen.orientation as ScreenOrientation & {
          lock?: (o: "landscape") => Promise<void>;
        };
        await orientation?.lock?.("landscape").catch(() => undefined);
      } else if (document.fullscreenElement) {
        screen.orientation?.unlock?.();
        await document.exitFullscreen();
      }
    } catch {
      /* overlay still covers the window */
    }
  }, []);

  // A plain `position: fixed` overlay is boxed in by any ancestor that is a
  // size container (AppShell's <main>) or clips/scrolls (the watch column) —
  // it covered only the content panel, with the column's scrollbar drawn over
  // it. The top layer (Popover API) escapes all of that without moving the
  // node, so the <video> keeps playing.
  useLayoutEffect(() => {
    const el = rootRef.current as (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void }) | null;
    if (!el?.showPopover) return;
    if (fullscreen) {
      el.setAttribute("popover", "manual");
      el.showPopover();
    } else if (el.hasAttribute("popover")) {
      if (el.matches(":popover-open")) el.hidePopover?.();
      el.removeAttribute("popover");
    }
  }, [fullscreen]);

  const toggleFullscreen = useCallback(() => {
    void setWindowFullscreen(!fullscreen);
  }, [fullscreen, setWindowFullscreen]);

  // Leaving fullscreen from outside (Android back gesture, the browser's own Esc) drops the overlay too.
  useEffect(() => {
    if (inTauri()) return;
    const onChange = () => {
      if (!document.fullscreenElement) setFullscreen(false);
    };
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  // Leaving the page (Stop, new episode, route change) must not strand the window fullscreen.
  const fullscreenRef = useRef(fullscreen);
  useEffect(() => {
    fullscreenRef.current = fullscreen;
  }, [fullscreen]);
  useEffect(
    () => () => {
      if (fullscreenRef.current) void setWindowFullscreen(false);
    },
    [setWindowFullscreen],
  );

  const activeRef = useRef(active);
  activeRef.current = active;
  const poke = useCallback(() => {
    if (!activeRef.current) {
      activeRef.current = true;
      setActive(true);
    }
    window.clearTimeout(idleTimer.current);
    idleTimer.current = window.setTimeout(() => {
      activeRef.current = false;
      setActive(false);
    }, IDLE_MS);
  }, []);
  useEffect(
    () => () => {
      window.clearTimeout(idleTimer.current);
      window.clearTimeout(tapTimer.current);
    },
    [],
  );

  // Start the idle countdown when playback starts, not on the first pointer move —
  // on a phone nothing moves, so the controls would otherwise never hide.
  useEffect(() => {
    if (!paused) poke();
  }, [paused, poke]);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setCompact(entry.contentRect.width < COMPACT_WIDTH));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // WebKitGTK exposes the webkit PiP API without a working implementation; browsers only.
  const pipSupported =
    !inTauri() &&
    (document.pictureInPictureEnabled || "webkitSetPresentationMode" in HTMLVideoElement.prototype);
  const togglePip = useCallback(async () => {
    const v = videoRef.current as PipVideo | null;
    if (!v) return;
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else if (document.pictureInPictureEnabled && v.requestPictureInPicture) await v.requestPictureInPicture();
      else
        v.webkitSetPresentationMode?.(
          v.webkitPresentationMode === "picture-in-picture" ? "inline" : "picture-in-picture",
        );
    } catch {
      /* refused (not ready, or the browser's own policy) */
    }
  }, []);

  // OS media controls: lock screen and notification on phones, MPRIS on Linux desktops.
  useEffect(() => {
    const ms = navigator.mediaSession;
    if (!ms || typeof MediaMetadata === "undefined") return;
    ms.metadata = new MediaMetadata({
      title: title ?? "Episode",
      artist: "Toki",
      artwork: artwork ? [{ src: artwork }] : [],
    });
    const handlers: [MediaSessionAction, MediaSessionActionHandler | null][] = [
      ["play", () => void videoRef.current?.play().catch(() => undefined)],
      ["pause", () => videoRef.current?.pause()],
      ["seekbackward", (d) => seekTo((videoRef.current?.currentTime ?? 0) - (d.seekOffset ?? TAP_SEEK))],
      ["seekforward", (d) => seekTo((videoRef.current?.currentTime ?? 0) + (d.seekOffset ?? TAP_SEEK))],
      ["seekto", (d) => d.seekTime != null && seekTo(d.seekTime)],
      ["nexttrack", nextLabel ? () => onNextRef.current?.() : null],
    ];
    const set = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try {
        ms.setActionHandler(action, handler);
      } catch {
        /* action not supported by this engine */
      }
    };
    handlers.forEach(([a, h]) => set(a, h));
    return () => {
      handlers.forEach(([a]) => set(a, null));
      ms.metadata = null;
    };
  }, [title, artwork, nextLabel, seekTo]);

  /** Touch: tap toggles the controls; double-tap a side third seeks, and more taps keep adding. */
  const onSurfaceTap = (e: React.PointerEvent<HTMLVideoElement>) => {
    if (e.pointerType === "mouse") return;
    const r = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - r.left;
    const zone = x < r.width / 3 ? "left" : x > (r.width * 2) / 3 ? "right" : "center";
    const now = performance.now();
    const prev = lastTap.current;
    lastTap.current = { t: now, zone };
    window.clearTimeout(tapTimer.current);
    if (ready && zone !== "center" && prev?.zone === zone && now - prev.t < DOUBLE_TAP_MS) {
      seekTo((videoRef.current?.currentTime ?? 0) + (zone === "left" ? -TAP_SEEK : TAP_SEEK));
      setSeekFlash((f) => ({ side: zone, amount: f?.side === zone ? f.amount + TAP_SEEK : TAP_SEEK, key: now }));
      return;
    }
    // Wait out a possible second tap before hiding, so a double-tap doesn't flash the controls.
    if (chromeAtDown.current && !paused) {
      tapTimer.current = window.setTimeout(() => setActive(false), DOUBLE_TAP_MS);
    }
  };

  useEffect(() => {
    if (!seekFlash) return;
    const t = window.setTimeout(() => setSeekFlash(null), 650);
    return () => window.clearTimeout(t);
  }, [seekFlash]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || isTypingTarget(e.target)) return;
      const v = videoRef.current;
      if (!v) return;
      let handled = true;
      switch (e.key) {
        case " ":
        case "k":
          togglePlay();
          break;
        case "ArrowLeft":
          seekTo(v.currentTime - 5);
          break;
        case "ArrowRight":
          seekTo(v.currentTime + 5);
          break;
        case "j":
          seekTo(v.currentTime - 10);
          break;
        case "l":
          seekTo(v.currentTime + 10);
          break;
        case "ArrowUp":
          setVolumeTo(v.volume + 0.05);
          break;
        case "ArrowDown":
          setVolumeTo(v.volume - 0.05);
          break;
        case "m":
          toggleMute();
          break;
        case "f":
          toggleFullscreen();
          break;
        case "c":
          if (subtitleUrl) setSubsOn((s) => !s);
          break;
        case "s":
          if (current) skip(current);
          break;
        case "n":
          if (onNext && nextLabel) onNext();
          break;
        case "Escape":
          if (fullscreen) void setWindowFullscreen(false);
          else handled = false;
          break;
        default:
          handled = false;
      }
      if (handled) {
        e.preventDefault();
        poke();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    togglePlay,
    seekTo,
    setVolumeTo,
    toggleMute,
    toggleFullscreen,
    setWindowFullscreen,
    fullscreen,
    subtitleUrl,
    current,
    skip,
    onNext,
    nextLabel,
    poke,
  ]);

  // ── Up next ───────────────────────────────────────────────────────────────
  const canUpNext = Boolean(onMarkWatched || (onNext && nextLabel));
  const showUpNext = canUpNext && ready && nearEnd && !upNextDismissed;
  const showSkip = Boolean(current && !autoSkip && !showUpNext);
  const sideOverlay = showSkip || showUpNext;

  async function markWatched() {
    await onMarkWatched?.();
    setMarked(true);
  }

  const chromeVisible = active || paused || menuOpen || scrubbing || !ready || Boolean(err);
  const at = useCallback(() => videoRef.current?.currentTime ?? 0, []);
  const onQualitySetting = settings?.onQuality;
  const onDubSetting = settings?.onDub;
  const handleQuality = useCallback(
    (q: string) => onQualitySetting?.(q, videoRef.current?.currentTime ?? 0),
    [onQualitySetting],
  );
  const handleDub = useCallback(
    (d: boolean) => onDubSetting?.(d, videoRef.current?.currentTime ?? 0),
    [onDubSetting],
  );
  const skipStatus = useMemo(
    () =>
      skipTimes === undefined
        ? "Looking up intro & credits times…"
        : !skipTimes.length
          ? "No intro & credits times for this episode on AniSkip yet."
          : duration > 0 && !segments.length
            ? "AniSkip has times for this episode, but for a different-length version, so they're not used."
            : segments.length
              ? `Skippable: ${segments.map((s) => s.kind).join(", ")} (from AniSkip).`
              : null,
    [skipTimes, duration, segments],
  );
  const VolumeIcon = muted || volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2;

  return (
    <div
      ref={rootRef}
      className={cn(
        "group/player relative h-full w-full select-none overflow-hidden bg-black",
        fullscreen ? "fixed inset-0 z-50 m-0 h-full max-h-none w-full max-w-none border-0 p-0" : className,
        !chromeVisible && "cursor-none",
      )}
      // Lifts subtitles above the control bar while it's showing (see .toki-video in index.css).
      data-chrome={chromeVisible ? "on" : "off"}
      data-touch={touchUI ? "on" : "off"}
      onPointerMove={poke}
      onPointerDown={poke}
      onPointerLeave={(e) => {
        // A lifted finger also "leaves"; only a mouse walking off should hide the controls.
        if (e.pointerType === "mouse" && !paused) setActive(false);
      }}
    >
      <video
        ref={videoRef}
        // touch-action: no double-tap zoom delay, so taps and double-taps register immediately.
        className="toki-video h-full w-full touch-manipulation object-contain"
        playsInline
        // Needed for the cross-origin <track> from the loopback proxy (it sends CORS *).
        crossOrigin="anonymous"
        aria-label={title ? `Playing ${title}` : "Episode player"}
        onPointerDown={(e) => {
          lastPointer.current = e.pointerType;
          chromeAtDown.current = chromeVisible;
        }}
        onPointerUp={onSurfaceTap}
        onClick={() => {
          if (lastPointer.current === "mouse") togglePlay();
        }}
        onDoubleClick={() => {
          if (lastPointer.current === "mouse") toggleFullscreen();
        }}
      />

      {seekFlash ? (
        <div
          key={seekFlash.key}
          className={cn(
            "toki-step-in pointer-events-none absolute inset-y-0 flex w-1/3 items-center justify-center bg-white/10",
            seekFlash.side === "left" ? "left-0 rounded-r-[50%]" : "right-0 rounded-l-[50%]",
          )}
        >
          <span className="flex items-center gap-1.5 rounded-full bg-black/55 px-3 py-1.5 text-sm font-semibold tabular-nums text-text">
            {seekFlash.side === "left" ? <RotateCcw className="size-4" aria-hidden /> : null}
            {seekFlash.side === "left" ? "−" : "+"}
            {seekFlash.amount}s
            {seekFlash.side === "right" ? <RotateCw className="size-4" aria-hidden /> : null}
          </span>
        </div>
      ) : null}

      {/* Top: title + hand-off / close */}
      <div
        className={cn(
          "pointer-events-none absolute inset-x-0 top-0 flex items-start gap-3 bg-gradient-to-b from-black/70 to-transparent px-4 pb-10 pt-3 transition-opacity duration-200",
          fullscreen && SAFE_AREA_TOP,
          chromeVisible ? "opacity-100 [&_button]:pointer-events-auto" : "opacity-0",
        )}
      >
        <div className="min-w-0 flex-1">
          {title ? <div className="truncate text-sm font-semibold text-text">{title}</div> : null}
          {notice ? <div className="truncate text-[11px] text-text-secondary">{notice}</div> : null}
        </div>
        {onOpenExternal ? (
          <button
            type="button"
            onClick={() => onOpenExternal(at())}
            className="flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium text-text/90 transition-colors hover:bg-white/10 hover:text-text"
            title="Continue in mpv from here"
          >
            <ExternalLink className="size-3.5" aria-hidden />
            Open in mpv
          </button>
        ) : null}
        {onClose ? (
          <CtrlButton label="Close player" onClick={onClose}>
            <X className="size-5" aria-hidden />
          </CtrlButton>
        ) : null}
      </div>

      {/* Center: loading / paused */}
      {!err && (!ready || waiting) ? (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 text-sm text-text-secondary">
          <Loader2 className="size-8 animate-spin text-text" aria-hidden />
          {!ready ? <span>Loading stream…</span> : null}
        </div>
      ) : null}
      {touchUI && chromeVisible && ready && !err && !seekFlash ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center gap-[12%]">
          <button
            type="button"
            onClick={() => seekTo((videoRef.current?.currentTime ?? 0) - TAP_SEEK)}
            className={cn(
              "pointer-events-auto flex size-12 items-center justify-center rounded-full bg-black/45 text-text backdrop-blur-sm active:bg-black/70",
              // Skip / up-next sit on the right; keep play centred but don't stack buttons under them.
              sideOverlay && "invisible",
            )}
            aria-label="Back 10 seconds"
          >
            <RotateCcw className="size-6" aria-hidden />
          </button>
          {waiting ? (
            // The loading spinner above sits in this slot.
            <span className="size-16" aria-hidden />
          ) : (
            <button
              type="button"
              onClick={togglePlay}
              className="pointer-events-auto flex size-16 items-center justify-center rounded-full bg-black/55 text-text backdrop-blur-sm active:bg-accent active:text-accent-fg"
              aria-label={paused ? "Play" : "Pause"}
            >
              {paused ? (
                <Play className="size-8 translate-x-0.5" fill="currentColor" aria-hidden />
              ) : (
                <Pause className="size-8" fill="currentColor" aria-hidden />
              )}
            </button>
          )}
          <button
            type="button"
            onClick={() => seekTo((videoRef.current?.currentTime ?? 0) + TAP_SEEK)}
            className={cn(
              "pointer-events-auto flex size-12 items-center justify-center rounded-full bg-black/45 text-text backdrop-blur-sm active:bg-black/70",
              sideOverlay && "invisible",
            )}
            aria-label="Forward 10 seconds"
          >
            <RotateCw className="size-6" aria-hidden />
          </button>
        </div>
      ) : !touchUI && !waiting && ready && paused && !ended && !err ? (
        <button
          type="button"
          onClick={togglePlay}
          className="absolute left-1/2 top-1/2 flex size-16 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full bg-black/55 text-text backdrop-blur-sm transition hover:bg-accent hover:text-accent-fg"
          aria-label="Play"
        >
          <Play className="size-7 translate-x-0.5" fill="currentColor" aria-hidden />
        </button>
      ) : null}

      {toast ? (
        <div className="toki-step-in pointer-events-none absolute left-1/2 top-14 -translate-x-1/2 rounded-md bg-black/70 px-3 py-1.5 text-xs text-text backdrop-blur-sm">
          {toast}
        </div>
      ) : null}

      {/* Right: skip / up next, above the control bar */}
      <div
        className={cn(
          "absolute z-10 flex flex-col items-end gap-2",
          compact ? "bottom-20 right-2" : "bottom-24 right-4",
          fullscreen && "mr-[env(safe-area-inset-right)]",
        )}
      >
        {current && showSkip ? (
          <button
            type="button"
            onClick={() => skip(current)}
            className={cn(
              "toki-step-in flex items-center gap-2 rounded-md border border-white/20 bg-black/65 font-semibold text-text backdrop-blur-sm transition-colors hover:border-accent hover:bg-accent hover:text-accent-fg active:bg-accent active:text-accent-fg",
              compact ? "px-3 py-1.5 text-xs" : "px-4 py-2 text-sm",
            )}
          >
            {SKIP_LABEL[current.kind]}
            <SkipForward className="size-4" aria-hidden />
          </button>
        ) : null}

        {showUpNext && compact ? (
          // Phone-size player: one row, so it fits under the title and over the bar.
          <div className="toki-step-in flex items-center gap-2 rounded-lg border border-white/10 bg-black/75 py-1.5 pl-3 pr-1.5 backdrop-blur-md">
            <div className="min-w-0">
              <div className="text-[10px] font-medium uppercase tracking-wide text-text-muted">
                {nextLabel ? "Up next" : "Finished"}
              </div>
              <div className="truncate text-[13px] font-semibold text-text">{nextLabel ?? "Last episode"}</div>
            </div>
            {onNext && nextLabel ? (
              <button type="button" onClick={onNext} className="toki-btn-primary h-9 whitespace-nowrap px-3">
                Play next
              </button>
            ) : null}
            {onMarkWatched ? (
              <button
                type="button"
                disabled={marked}
                onClick={() => void markWatched()}
                className="flex size-9 shrink-0 items-center justify-center rounded-md border border-border text-text-secondary disabled:opacity-100"
                aria-label={marked ? "Marked watched" : "Mark watched"}
                title={marked ? "Marked watched" : "Mark watched"}
              >
                <Check className={cn("size-4", marked && "text-success")} aria-hidden />
              </button>
            ) : null}
            <button
              type="button"
              onClick={() => setUpNextDismissed(true)}
              className="flex size-9 shrink-0 items-center justify-center rounded-md text-text-muted"
              aria-label="Dismiss"
            >
              <X className="size-4" aria-hidden />
            </button>
          </div>
        ) : showUpNext ? (
          <div className="toki-step-in w-64 rounded-lg border border-white/10 bg-black/75 p-3 backdrop-blur-md">            <div className="flex items-start justify-between gap-2">
              <div>
                <div className="toki-label">{nextLabel ? "Up next" : "Finished"}</div>
                <div className="mt-0.5 text-sm font-semibold text-text">{nextLabel ?? "Last episode"}</div>
              </div>
              <button
                type="button"
                onClick={() => setUpNextDismissed(true)}
                className="rounded p-0.5 text-text-muted hover:text-text"
                aria-label="Dismiss"
              >
                <X className="size-4" aria-hidden />
              </button>
            </div>
            <div className="mt-3 flex gap-2">
              {onNext && nextLabel ? (
                <button type="button" onClick={onNext} className="toki-btn-primary flex-1">
                  Play next
                </button>
              ) : null}
              {onMarkWatched ? (
                <button
                  type="button"
                  disabled={marked}
                  onClick={() => void markWatched()}
                  className={cn("toki-btn flex items-center justify-center gap-1.5", !(onNext && nextLabel) && "flex-1")}
                >
                  {marked ? (
                    <>
                      <Check className="size-3.5 text-success" aria-hidden /> Marked
                    </>
                  ) : (
                    "Mark watched"
                  )}
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      {/* Bottom: control bar */}
      <div
        className={cn(
          // The gradient is click-through; only the controls inside take pointer events.
          "pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/85 via-black/50 to-transparent pb-3 pt-12 transition-opacity duration-200",
          compact ? "px-2" : "px-4",
          fullscreen && SAFE_AREA_BOTTOM,
          chromeVisible ? "opacity-100 [&>*]:pointer-events-auto" : "opacity-0",
        )}
      >
        {/* Seek bar */}
        <PlayerSeekBar
          timelineRef={timelineRef}
          videoRef={videoRef}
          timeTextRef={timeTextRef}
          duration={duration}
          segments={segments}
          chromeVisible={chromeVisible}
          touchUI={touchUI}
          scrubbing={scrubbing}
          playlistUrl={playlistUrl}
          onSeek={seekTo}
          onScrubbingChange={setScrubbing}
        />

        <div className="mt-1.5 flex items-center gap-1 text-text">
          {/* Touch gets play/pause and ±10s in the middle of the picture instead. */}
          {!touchUI ? (
            <CtrlButton label={paused ? "Play (k)" : "Pause (k)"} onClick={togglePlay}>
              {paused ? (
                <Play className="size-5" fill="currentColor" aria-hidden />
              ) : (
                <Pause className="size-5" fill="currentColor" aria-hidden />
              )}
            </CtrlButton>
          ) : null}
          {!touchUI && !compact ? (
            <>
              <CtrlButton label="Back 10s (j)" onClick={() => seekTo((videoRef.current?.currentTime ?? 0) - 10)}>
                <RotateCcw className="size-[18px]" aria-hidden />
              </CtrlButton>
              <CtrlButton label="Forward 10s (l)" onClick={() => seekTo((videoRef.current?.currentTime ?? 0) + 10)}>
                <RotateCw className="size-[18px]" aria-hidden />
              </CtrlButton>
            </>
          ) : null}

          <div className="group/vol flex items-center">
            <CtrlButton label={muted ? "Unmute (m)" : "Mute (m)"} onClick={toggleMute}>
              <VolumeIcon className="size-5" aria-hidden />
            </CtrlButton>
            {/* Phones have hardware volume (and iOS ignores video.volume entirely). */}
            {!touchUI ? (
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={muted ? 0 : volume}
              onChange={(e) => setVolumeTo(Number(e.target.value))}
              aria-label="Volume"
              className="toki-range w-0 opacity-0 transition-all duration-150 group-focus-within/vol:w-20 group-focus-within/vol:opacity-100 group-hover/vol:w-20 group-hover/vol:opacity-100"
              style={{ "--fill": `${(muted ? 0 : volume) * 100}%` } as CSSProperties}
            />
            ) : null}
          </div>

          <span className={cn("text-xs tabular-nums text-text-secondary", compact ? "ml-1" : "ml-2")}>
            <span ref={timeTextRef} /> <span className="text-text-muted">/ {formatTime(duration)}</span>
          </span>

          <div className="flex-1" />

          {settings ? (
            <PlaybackMenu
              variant="icon"
              quality={settings.quality}
              qualityLabel={settings.qualityLabel}
              onQuality={handleQuality}
              dub={settings.dub}
              onDub={handleDub}
              autoSkip={settings.autoSkip}
              onAutoSkip={settings.onAutoSkip}
              speed={rate}
              onSpeed={setSpeed}
              skipStatus={skipStatus}
              onOpenChange={setMenuOpen}
            />
          ) : null}

          {pipSupported ? (
            <CtrlButton label="Picture in picture" onClick={() => void togglePip()} pressed={pip}>
              <PictureInPicture2 className="size-5" aria-hidden />
            </CtrlButton>
          ) : null}
          {subtitleUrl ? (
            <CtrlButton
              label={subsOn ? "Hide subtitles (c)" : "Show subtitles (c)"}
              onClick={() => setSubsOn((s) => !s)}
              pressed={subsOn}
            >
              {subsOn ? (
                <Captions className="size-5" aria-hidden />
              ) : (
                <CaptionsOff className="size-5" aria-hidden />
              )}
            </CtrlButton>
          ) : null}
          <CtrlButton label={fullscreen ? "Exit fullscreen (f)" : "Fullscreen (f)"} onClick={toggleFullscreen}>
            {fullscreen ? <Minimize className="size-5" aria-hidden /> : <Maximize className="size-5" aria-hidden />}
          </CtrlButton>
        </div>
      </div>

      {err ? (
        <div
          className="absolute inset-x-0 top-0 bg-error/90 px-3 py-2 text-center text-xs text-white"
          role="alert"
        >
          {err}
        </div>
      ) : null}
    </div>
  );
}

type PlayerSeekBarProps = {
  timelineRef: RefObject<TimelineHandle | null>;
  videoRef: RefObject<HTMLVideoElement | null>;
  timeTextRef: RefObject<HTMLSpanElement | null>;
  duration: number;
  segments: SkipSegment[];
  chromeVisible: boolean;
  touchUI: boolean;
  scrubbing: boolean;
  playlistUrl: string;
  onSeek: (t: number) => void;
  onScrubbingChange: (scrubbing: boolean) => void;
};

/**
 * Isolated seek bar and timeline updater: writes high-frequency playback
 * progress, buffered range, hover preview, ARIA slider attributes, and the
 * time readout directly to DOM refs so steady-state playback and pointer
 * sweeps trigger zero React re-renders.
 */
const PlayerSeekBar = memo(function PlayerSeekBar({
  timelineRef,
  videoRef,
  timeTextRef,
  duration,
  segments,
  chromeVisible,
  touchUI,
  scrubbing,
  playlistUrl,
  onSeek,
  onScrubbingChange,
}: PlayerSeekBarProps) {
  const seekRef = useRef<HTMLDivElement | null>(null);
  const bufferedBarRef = useRef<HTMLDivElement | null>(null);
  const playedBarRef = useRef<HTMLDivElement | null>(null);
  const thumbRef = useRef<HTMLDivElement | null>(null);
  const hoverBubbleRef = useRef<HTMLDivElement | null>(null);
  const hoverTimeRef = useRef<HTMLSpanElement | null>(null);
  const hoverSegRef = useRef<HTMLSpanElement | null>(null);
  const rectRef = useRef<{ left: number; width: number } | null>(null);
  const scrubTimeRef = useRef<number | null>(null);

  const chromeVisibleRef = useRef(chromeVisible);
  const durationRef = useRef(duration);
  const segmentsRef = useRef(segments);
  chromeVisibleRef.current = chromeVisible;
  durationRef.current = duration;
  segmentsRef.current = segments;

  const writePlayed = useCallback(
    (shown: number, dur: number) => {
      const p = timelinePct(shown, dur);
      if (playedBarRef.current) playedBarRef.current.style.width = p;
      if (thumbRef.current) thumbRef.current.style.left = p;
      const formatted = formatTime(shown);
      if (timeTextRef.current) timeTextRef.current.textContent = formatted;
      if (seekRef.current) {
        seekRef.current.setAttribute("aria-valuenow", String(Math.round(shown)));
        seekRef.current.setAttribute("aria-valuetext", `${formatted} of ${formatTime(dur)}`);
      }
    },
    [timeTextRef],
  );

  const writeBuffered = useCallback((bufferedEnd: number, dur: number) => {
    if (bufferedBarRef.current) bufferedBarRef.current.style.width = timelinePct(bufferedEnd, dur);
  }, []);

  const hideHover = useCallback(() => {
    if (hoverBubbleRef.current) hoverBubbleRef.current.style.display = "none";
  }, []);

  const writeHover = useCallback((x: number, t: number) => {
    const bubble = hoverBubbleRef.current;
    if (!bubble) return;
    if (durationRef.current <= 0) {
      bubble.style.display = "none";
      return;
    }
    bubble.style.display = "";
    bubble.style.left = `${x}px`;
    const displayT = scrubTimeRef.current ?? t;
    if (hoverTimeRef.current) hoverTimeRef.current.textContent = formatTime(displayT);
    const seg = segmentsRef.current.find((s) => t >= s.start && t < s.end) ?? null;
    if (hoverSegRef.current) {
      if (seg) {
        hoverSegRef.current.textContent = ` · ${SKIPPABLE_LABEL[seg.kind]}`;
        hoverSegRef.current.style.display = "";
      } else {
        hoverSegRef.current.textContent = "";
        hoverSegRef.current.style.display = "none";
      }
    }
  }, []);

  const flushFromVideo = useCallback(
    (timeOverride?: number, durationOverride?: number) => {
      const v = videoRef.current;
      const dur = durationOverride ?? durationRef.current;
      const currentT = dur > 0 ? (timeOverride ?? v?.currentTime ?? 0) : 0;
      const shown = scrubTimeRef.current ?? currentT;
      writePlayed(shown, dur);
      writeBuffered(dur > 0 ? computeBufferedEnd(v?.buffered, currentT) : 0, dur);
    },
    [videoRef, writePlayed, writeBuffered],
  );

  useImperativeHandle(
    timelineRef,
    () => ({
      sync: flushFromVideo,
      reset: () => {
        scrubTimeRef.current = null;
        hideHover();
        writePlayed(0, 0);
        writeBuffered(0, 0);
      },
    }),
    [flushFromVideo, hideHover, writePlayed, writeBuffered],
  );

  const refreshRect = useCallback(() => {
    const el = seekRef.current;
    if (!el) {
      rectRef.current = null;
      return null;
    }
    const r = el.getBoundingClientRect();
    const cached = { left: r.left, width: r.width };
    rectRef.current = cached;
    return cached;
  }, []);

  useEffect(() => {
    const el = seekRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      refreshRect();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [refreshRect]);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const onTimeUpdate = () => {
      if (!chromeVisibleRef.current) return;
      const dur = Number.isFinite(v.duration) ? v.duration : durationRef.current;
      if (scrubTimeRef.current === null) {
        writePlayed(v.currentTime, dur);
      }
      writeBuffered(computeBufferedEnd(v.buffered, v.currentTime), dur);
    };
    const onProgress = () => {
      if (!chromeVisibleRef.current) return;
      const dur = Number.isFinite(v.duration) ? v.duration : durationRef.current;
      writeBuffered(computeBufferedEnd(v.buffered, v.currentTime), dur);
    };
    const onDiscrete = () => {
      if (!chromeVisibleRef.current) return;
      flushFromVideo();
    };
    v.addEventListener("timeupdate", onTimeUpdate);
    v.addEventListener("progress", onProgress);
    v.addEventListener("seeked", onDiscrete);
    v.addEventListener("durationchange", onDiscrete);
    v.addEventListener("loadedmetadata", onDiscrete);
    return () => {
      v.removeEventListener("timeupdate", onTimeUpdate);
      v.removeEventListener("progress", onProgress);
      v.removeEventListener("seeked", onDiscrete);
      v.removeEventListener("durationchange", onDiscrete);
      v.removeEventListener("loadedmetadata", onDiscrete);
    };
  }, [videoRef, writePlayed, writeBuffered, flushFromVideo]);

  useLayoutEffect(() => {
    if (chromeVisible) flushFromVideo();
  }, [chromeVisible, duration, flushFromVideo]);

  useLayoutEffect(() => {
    scrubTimeRef.current = null;
    hideHover();
    writePlayed(0, 0);
    writeBuffered(0, 0);
  }, [playlistUrl, hideHover, writePlayed, writeBuffered]);

  const pct = (t: number) => timelinePct(t, duration);

  return (
    <div
      ref={seekRef}
      role="slider"
      tabIndex={0}
      aria-label="Seek"
      aria-valuemin={0}
      aria-valuemax={Math.round(duration)}
      // touch-none: dragging the bar scrubs instead of scrolling the page.
      className={cn("group/seek relative flex cursor-pointer touch-none items-center", touchUI ? "h-8" : "h-4")}
      onPointerEnter={() => {
        refreshRect();
      }}
      onPointerDown={(e) => {
        if (duration <= 0) return;
        e.currentTarget.setPointerCapture?.(e.pointerId);
        const rect = refreshRect();
        const h = computeSeekPosition(e.clientX, rect, duration);
        scrubTimeRef.current = h.t;
        onScrubbingChange(true);
        writePlayed(h.t, duration);
        writeHover(h.x, h.t);
      }}
      onPointerMove={(e) => {
        const rect = rectRef.current ?? refreshRect();
        const h = computeSeekPosition(e.clientX, rect, duration);
        if (scrubTimeRef.current !== null) {
          scrubTimeRef.current = h.t;
          writePlayed(h.t, duration);
        }
        writeHover(h.x, h.t);
      }}
      onPointerUp={(e) => {
        // Touch has no hover: the time bubble is only for the duration of the drag.
        if (e.pointerType !== "mouse") hideHover();
        if (scrubTimeRef.current === null) return;
        const rect = rectRef.current ?? refreshRect();
        const target = computeSeekPosition(e.clientX, rect, duration).t;
        scrubTimeRef.current = null;
        onScrubbingChange(false);
        onSeek(target);
      }}
      onPointerCancel={() => {
        hideHover();
        if (scrubTimeRef.current !== null) {
          scrubTimeRef.current = null;
          onScrubbingChange(false);
          flushFromVideo();
        }
      }}
      onPointerLeave={hideHover}
    >
      <div
        className={cn(
          "relative w-full overflow-hidden rounded-full bg-white/20 transition-[height] duration-150",
          touchUI ? "h-1.5" : "h-1 group-hover/seek:h-1.5",
        )}
      >
        <div
          ref={bufferedBarRef}
          data-timeline-buffered
          className="absolute inset-y-0 left-0 bg-white/30"
          style={INITIAL_WIDTH_STYLE}
        />
        <div
          ref={playedBarRef}
          data-timeline-played
          className="absolute inset-y-0 left-0 bg-accent"
          style={INITIAL_WIDTH_STYLE}
        />
        {/* Skippable ranges sit on top so they stay visible once played. */}
        {segments.map((s) => (
          <div
            key={s.id}
            className="absolute inset-y-0 border-x border-black/70 bg-info/75"
            style={{ left: pct(s.start), width: `calc(${pct(s.end)} - ${pct(s.start)})` }}
          />
        ))}
      </div>
      {segments.map((s) =>
        duration > 0 && (s.end - s.start) / duration > 0.035 ? (
          <span
            key={s.id}
            className="pointer-events-none absolute bottom-full mb-0.5 text-[10px] font-semibold uppercase tracking-wide text-info"
            // Right-half segments (credits) hang off their end so the label isn't clipped.
            style={
              s.start > duration / 2 ? { right: `calc(100% - ${pct(s.end)})` } : { left: pct(s.start) }
            }
          >
            {s.kind}
          </span>
        ) : null,
      )}
      <div
        ref={thumbRef}
        data-timeline-thumb
        className={cn(
          "pointer-events-none absolute top-1/2 size-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent shadow transition-transform duration-150",
          scrubbing || touchUI ? "scale-100" : "scale-0 group-hover/seek:scale-100",
          touchUI && (scrubbing ? "size-5" : "size-3.5"),
        )}
        style={INITIAL_LEFT_STYLE}
      />
      <div
        ref={hoverBubbleRef}
        data-timeline-hover
        className="pointer-events-none absolute bottom-5 -translate-x-1/2 whitespace-nowrap rounded bg-black/80 px-1.5 py-0.5 text-[11px] tabular-nums text-text"
        style={INITIAL_HIDDEN_STYLE}
      >
        <span ref={hoverTimeRef} />
        <span ref={hoverSegRef} className="text-info" style={INITIAL_HIDDEN_STYLE} />
      </div>
    </div>
  );
});

/** Notches and home indicators, once the player owns the whole screen. */
const SAFE_AREA_TOP =
  "pt-[max(0.75rem,env(safe-area-inset-top))] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))]";
const SAFE_AREA_BOTTOM =
  "pb-[max(0.75rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))]";

function CtrlButton({
  label,
  onClick,
  pressed,
  children,
}: {
  label: string;
  onClick: () => void;
  pressed?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      aria-pressed={pressed}
      className="flex h-9 min-w-9 items-center justify-center rounded-md px-1.5 text-text/90 transition-colors hover:bg-white/10 hover:text-text"
    >
      {children}
    </button>
  );
}
