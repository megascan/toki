import { useEffect, useRef, useState } from "react";
import Hls from "hls.js";
import { cn } from "@/lib/utils";

type Props = {
  playlistUrl: string;
  subtitleUrl?: string | null;
  title?: string;
  onEnded?: () => void;
  onError?: (message: string) => void;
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

/**
 * In-app HLS player. Streams come from Toki's loopback proxy (referrer injected).
 */
export function EmbeddedPlayer({
  playlistUrl,
  subtitleUrl,
  title,
  onEnded,
  onError,
  className,
}: Props) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const hlsRef = useRef<Hls | null>(null);
  const onEndedRef = useRef(onEnded);
  const onErrorRef = useRef(onError);
  const [ready, setReady] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // Keep latest callbacks without re-creating the media pipeline every render.
  useEffect(() => {
    onEndedRef.current = onEnded;
    onErrorRef.current = onError;
  }, [onEnded, onError]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !playlistUrl) return;

    let cancelled = false;
    setErr(null);
    setReady(false);

    const reportError = (msg: string) => {
      if (cancelled || isAbortMessage(msg)) return;
      setErr(msg);
      onErrorRef.current?.(msg);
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

    let hls: Hls | null = null;

    if (Hls.isSupported()) {
      hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        // Fewer aggressive retries that abort and re-fire errors.
        manifestLoadingMaxRetry: 2,
        levelLoadingMaxRetry: 2,
        fragLoadingMaxRetry: 3,
        xhrSetup(xhr) {
          xhr.withCredentials = false;
        },
      });
      hlsRef.current = hls;
      hls.loadSource(playlistUrl);
      hls.attachMedia(video);

      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (cancelled) return;
        setReady(true);
        void video.play().catch((e) => {
          if (cancelled) return;
          const msg = e instanceof Error ? e.message : String(e);
          // AbortError is normal when React Strict Mode remounts or we tear down.
          if (e instanceof DOMException && e.name === "AbortError") return;
          if (isAbortMessage(msg)) return;
          // Autoplay policy — user can press play; don't spam parent error banner.
          setErr(msg.includes("interact") || msg.includes("user") ? null : msg);
          if (!isAbortMessage(msg) && !/play\(\)|autoplay|not allowed/i.test(msg)) {
            // keep local only for soft autoplay issues
          }
        });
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
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          try {
            hls?.recoverMediaError();
          } catch {
            /* ignore */
          }
          return;
        }
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          try {
            hls?.startLoad();
          } catch {
            reportError("Network error loading stream (proxy/CDN).");
            hls?.destroy();
          }
          return;
        }
        reportError(`HLS error: ${data.details}`);
        try {
          hls?.destroy();
        } catch {
          /* ignore */
        }
      });
    } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.src = playlistUrl;
      const onMeta = () => {
        if (cancelled) return;
        setReady(true);
        void video.play().catch(() => undefined);
      };
      video.addEventListener("loadedmetadata", onMeta, { once: true });
    } else {
      reportError("HLS not supported in this WebView.");
    }

    return () => {
      cancelled = true;
      video.removeEventListener("error", onVidError);
      video.removeEventListener("ended", onVidEnded);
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
      hlsRef.current = null;
      // Detach without video.load() — load() aborts and spams "operation was aborted".
      try {
        video.removeAttribute("src");
        video.removeAttribute("srcObject");
        while (video.firstChild) video.removeChild(video.firstChild);
      } catch {
        /* ignore */
      }
    };
  }, [playlistUrl]); // only re-init when the stream URL changes

  // Subtitles via <track>
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const existing = video.querySelectorAll("track");
    existing.forEach((t) => t.remove());
    if (!subtitleUrl) return;

    const track = document.createElement("track");
    track.kind = "subtitles";
    track.label = "Subtitles";
    track.srclang = "en";
    track.src = subtitleUrl;
    track.default = true;
    video.appendChild(track);

    const enable = () => {
      try {
        if (video.textTracks[0]) video.textTracks[0].mode = "showing";
      } catch {
        /* ignore */
      }
    };
    video.addEventListener("loadeddata", enable);
    enable();
    return () => {
      video.removeEventListener("loadeddata", enable);
      track.remove();
    };
  }, [subtitleUrl, playlistUrl]);

  return (
    <div className={cn("relative h-full w-full bg-black", className)}>
      <video
        ref={videoRef}
        className="h-full w-full object-contain"
        controls
        playsInline
        // Avoid CORS mode that can force extra aborts on some WebKit builds.
        aria-label={title ? `Playing ${title}` : "Episode player"}
      />
      {!ready && !err ? (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center text-sm text-text-secondary">
          Loading stream…
        </div>
      ) : null}
      {err ? (
        <div
          className="absolute inset-x-0 bottom-0 bg-error/90 px-3 py-2 text-center text-xs text-white"
          role="alert"
        >
          {err}
        </div>
      ) : null}
    </div>
  );
}
