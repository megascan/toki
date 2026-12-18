import { Check, Copy, Loader2, MonitorPlay, RotateCw, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import {
  type CodecProbe,
  codecProbe,
  restartApp,
  webviewCanPlayStreams,
} from "@/lib/codecs";
import { cn } from "@/lib/utils";

const POLL_MS = 3000;
/** Set just before our own restart, so the next launch knows the restart didn't fix it. */
const RESTARTED_KEY = "toki.codecs.restartedAt";
const RESTART_WINDOW_MS = 5 * 60_000;
/** A stale registry can hide newly installed plugins from WebKit. */
const CLEAR_CACHE_COMMAND = "rm -rf ~/.cache/gstreamer-1.0";

/** Read-and-clear: did Toki restart itself for codecs a moment ago? */
function consumeRecentRestart(): boolean {
  const at = Number(localStorage.getItem(RESTARTED_KEY));
  localStorage.removeItem(RESTARTED_KEY);
  return Number.isFinite(at) && at > 0 && Date.now() - at < RESTART_WINDOW_MS;
}
/** The player fires this when it hits a decode failure, to bring the modal back. */
export const CODEC_HELP_EVENT = "toki:codec-help";

// "Not now" lasts for this launch; the modal is back next time until it's fixed.
let dismissedThisSession = false;

/**
 * Shown at launch when the WebView can't decode provider streams (Linux
 * without GStreamer's H.264/AAC plugins). Waits for the user to install them,
 * confirms each piece as it appears, then offers the restart WebKit needs.
 */
export function CodecSetupModal() {
  // WebKitGTK fixes this at launch, so one read is the truth for this process.
  const [canPlay] = useState(webviewCanPlayStreams);
  const [open, setOpen] = useState(!canPlay && !dismissedThisSession);
  const [probe, setProbe] = useState<CodecProbe | null>(null);
  const [probeFailed, setProbeFailed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [afterRestart] = useState(consumeRecentRestart);

  const recheck = useCallback(async () => {
    try {
      const next = await codecProbe();
      setProbe(next);
      setProbeFailed(next === null);
    } catch {
      setProbeFailed(true);
    }
  }, []);

  useEffect(() => {
    if (canPlay) return;
    const reopen = () => setOpen(true);
    window.addEventListener(CODEC_HELP_EVENT, reopen);
    return () => window.removeEventListener(CODEC_HELP_EVENT, reopen);
  }, [canPlay]);

  const waiting = open && !probeFailed && !probe?.ready;
  useEffect(() => {
    if (!open || canPlay) return;
    void recheck();
  }, [open, canPlay, recheck]);
  useEffect(() => {
    if (!waiting) return;
    // Poll while they install, and check right away when they come back from the terminal.
    const t = window.setInterval(() => void recheck(), POLL_MS);
    const onFocus = () => void recheck();
    window.addEventListener("focus", onFocus);
    return () => {
      window.clearInterval(t);
      window.removeEventListener("focus", onFocus);
    };
  }, [waiting, recheck]);

  const dismiss = useCallback(() => {
    dismissedThisSession = true;
    setOpen(false);
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismiss();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, dismiss]);

  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(t);
  }, [copied]);

  // Browser preview has no backend to check against; nothing to offer there.
  if (canPlay || !open || probeFailed) return null;

  const installed = probe?.ready ?? false;
  // Installed, restarted, and the WebView still can't decode: don't loop on "Restart".
  const stuck = installed && afterRestart;
  const command = stuck ? CLEAR_CACHE_COMMAND : probe?.installCommand;

  async function copy() {
    if (!command) return;
    try {
      await navigator.clipboard.writeText(command);
      setCopied(true);
    } catch {
      /* the command stays selectable */
    }
  }

  async function restart() {
    setRestarting(true);
    localStorage.setItem(RESTARTED_KEY, String(Date.now()));
    try {
      await restartApp();
    } catch {
      localStorage.removeItem(RESTARTED_KEY);
      setRestarting(false);
    }
  }

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-6 backdrop-blur-sm">
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="codec-title"
        aria-describedby="codec-desc"
        className="toki-step-in w-full max-w-lg rounded-lg border border-border bg-surface p-5 shadow-2xl"
      >
        <div className="flex items-start gap-3">
          <div
            className={cn(
              "flex size-9 shrink-0 items-center justify-center rounded-md",
              installed && !stuck
                ? "bg-success/15 text-success"
                : "bg-accent/10 text-accent",
            )}
          >
            {installed && !stuck ? (
              <Check className="size-5" aria-hidden />
            ) : (
              <MonitorPlay className="size-5" aria-hidden />
            )}
          </div>
          <div className="min-w-0 flex-1">
            <h2 id="codec-title" className="text-base font-semibold text-text">
              {stuck
                ? "Codecs found, but the player can't use them yet"
                : installed
                  ? "Codecs installed"
                  : "In-app playback needs video codecs"}
            </h2>
            <p id="codec-desc" className="mt-1 text-sm text-text-secondary">
              {stuck
                ? "GStreamer is probably still using its old plugin cache. Clear it, then restart Toki."
                : installed
                  ? "Everything's in place. Restart Toki so the player can load them."
                  : "Toki plays episodes through your system's GStreamer, which is missing the H.264/AAC decoders these streams use. Install them once and Toki will notice."}
            </p>
          </div>
          <button
            type="button"
            onClick={dismiss}
            className="flex size-8 shrink-0 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-surface-hover hover:text-text"
            aria-label="Not now"
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>

        {probe?.applies && probe.components.length ? (
          <ul
            className="mt-4 grid grid-cols-2 gap-x-4 gap-y-1.5"
            aria-label="Required components"
          >
            {probe.components.map((c) => (
              <li key={c.id} className="flex items-center gap-2 text-[13px]">
                {c.found ? (
                  <Check
                    className="size-3.5 shrink-0 text-success"
                    aria-hidden
                  />
                ) : (
                  <X className="size-3.5 shrink-0 text-error" aria-hidden />
                )}
                <span className={c.found ? "text-text-secondary" : "text-text"}>
                  {c.label}
                </span>
                <span className="sr-only">
                  {c.found ? "installed" : "missing"}
                </span>
              </li>
            ))}
          </ul>
        ) : null}

        {(!installed || stuck) && probe?.applies ? (
          <div className="mt-4">
            <div className="toki-label">
              {!command
                ? "Install"
                : !stuck && probe.distroName
                  ? `Run in a terminal · ${probe.distroName}`
                  : "Run in a terminal"}
            </div>
            {command ? (
              <div className="mt-1.5 flex items-start gap-2 rounded-md border border-border bg-bg py-1.5 pl-3 pr-1.5">
                <code className="min-w-0 flex-1 select-all break-words py-1 font-mono text-[12px] leading-relaxed text-text">
                  {command}
                </code>
                <button
                  type="button"
                  onClick={() => void copy()}
                  className="flex h-7 shrink-0 items-center gap-1.5 rounded px-2 text-xs text-text-secondary transition-colors hover:bg-surface-hover hover:text-text"
                >
                  {copied ? (
                    <Check className="size-3.5 text-success" aria-hidden />
                  ) : (
                    <Copy className="size-3.5" aria-hidden />
                  )}
                  {copied ? "Copied" : "Copy"}
                </button>
              </div>
            ) : probe.guideUrl ? (
              <p className="mt-1.5 text-sm text-text-secondary">
                On {probe.distroName ?? "this distribution"}, H.264 and AAC come
                from extra repositories that are set up differently per release,
                so Toki won't guess a command.{" "}
                <a
                  href={probe.guideUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="font-medium text-accent hover:underline"
                >
                  Open the codec guide ↗
                </a>
              </p>
            ) : (
              <p className="mt-1.5 text-sm text-text-secondary">
                Install the GStreamer plugins that provide the missing pieces —
                usually your distribution's{" "}
                <span className="text-text">libav</span>,{" "}
                <span className="text-text">good</span> and{" "}
                <span className="text-text">bad</span> plugin packages.
              </p>
            )}
            {!stuck ? (
              <>
                <p className="mt-2 text-[11px] text-text-muted">
                  {command ? "Suggested packages. " : ""}Toki checks for the
                  codecs themselves, so any packages that provide them work.
                </p>
                <MissingElements components={probe.components} />
              </>
            ) : null}
          </div>
        ) : null}

        {!probe?.applies && probe ? (
          <p className="mt-4 text-sm text-text-secondary">
            This system's WebView can't decode H.264/AAC video. Use Open in mpv
            to watch.
          </p>
        ) : null}

        <div className="mt-5 flex items-center justify-between gap-3">
          {installed ? (
            <span className="text-xs text-text-muted">
              Open in mpv works in the meantime.
            </span>
          ) : probe?.applies ? (
            <span
              className="flex items-center gap-2 text-xs text-text-muted"
              role="status"
              aria-live="polite"
            >
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
              Waiting for install…
            </span>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <button type="button" onClick={dismiss} className="toki-btn">
              Not now
            </button>
            {installed ? (
              <button
                type="button"
                disabled={restarting}
                onClick={() => void restart()}
                className="toki-btn-primary flex items-center gap-1.5"
              >
                <RotateCw
                  className={cn("size-3.5", restarting && "animate-spin")}
                  aria-hidden
                />
                Restart Toki
              </button>
            ) : null}
          </div>
        </div>
        {!installed && probe?.applies ? (
          <p className="mt-3 text-[11px] text-text-muted">
            Open in mpv works without these.
          </p>
        ) : null}
      </div>
    </div>
  );
}

/** The exact GStreamer elements behind each missing piece, for anyone mapping them to other packages. */
function MissingElements({
  components,
}: {
  components: CodecProbe["components"];
}) {
  const missing = components.filter((c) => !c.found);
  if (!missing.length) return null;
  return (
    <details className="mt-1.5 text-[11px] text-text-muted">
      <summary className="cursor-pointer select-none hover:text-text-secondary">
        GStreamer elements Toki looks for
      </summary>
      <ul className="mt-1.5 space-y-1 pl-3">
        {missing.map((c) => (
          <li key={c.id}>
            <span className="text-text-secondary">{c.label}:</span>{" "}
            {c.elements.length > 1 ? "any of " : ""}
            {c.elements.map((e, i) => (
              <span key={e}>
                {i > 0 ? ", " : ""}
                <code className="font-mono text-text-secondary">{e}</code>
              </span>
            ))}
          </li>
        ))}
      </ul>
    </details>
  );
}
