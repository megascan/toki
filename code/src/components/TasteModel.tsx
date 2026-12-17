/**
 * Taste model UI bits shared by setup, Settings → Discovery and For you:
 * download progress, install status, and the first scan's "reading synopses" bar.
 */

import { Loader2 } from "lucide-react";
import { useEffect, useState } from "react";
import { SettingsRow } from "@/components/settings";
import {
  cancelEmbedderInstall,
  type EmbedderStatus,
  embedderStatus,
  type Progress,
  removeEmbedder,
  startEmbedderInstall,
  useEmbedderInstall,
} from "@/lib/discover/embedder";
import { markStepsDone } from "@/lib/setup";

export const mb = (bytes: number) => `${Math.round(bytes / 1_000_000)} MB`;

export function ProgressBar({
  progress,
  label,
}: {
  progress: Progress | null;
  label: string;
}) {
  const pct = progress?.total
    ? Math.min(100, (progress.done / progress.total) * 100)
    : 0;
  return (
    <div
      className="h-1.5 overflow-hidden rounded-full bg-surface-active"
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(pct)}
    >
      <div
        className="h-full rounded-full bg-accent transition-[width] duration-300"
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}

/** Rust-side status, refreshed whenever a download starts or ends (or on `refresh`). */
export function useEmbedderStatus(): [EmbedderStatus | null, () => void] {
  const { phase } = useEmbedderInstall();
  const [status, setStatus] = useState<EmbedderStatus | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    void revision;
    let cancelled = false;
    void embedderStatus()
      .then((s) => !cancelled && setStatus(s))
      .catch(() => undefined);
    if (phase === "done") markStepsDone(["taste-model"]);
    return () => {
      cancelled = true;
    };
  }, [phase, revision]);
  return [status, () => setRevision((r) => r + 1)];
}

/** "120 / 352 MB" under a bar. */
export function DownloadProgress({ progress }: { progress: Progress | null }) {
  return (
    <div className="space-y-1.5">
      <ProgressBar progress={progress} label="Downloading the taste model" />
      <p className="text-xs tabular-nums text-text-muted">
        {progress?.total
          ? `${mb(progress.done)} / ${mb(progress.total)}`
          : "Starting download…"}
      </p>
    </div>
  );
}

/** Settings → Discovery row: download / progress / remove. */
export function TasteModelRow() {
  const install = useEmbedderInstall();
  const [status, refresh] = useEmbedderStatus();
  const [removing, setRemoving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!status?.supported) return null;

  const downloading = install.phase === "downloading";
  const hint = status.installed
    ? "Installed. For you also matches on what shows are about, and says which show on your list a pick is like. Runs on this computer."
    : `Optional ${mb(status.downloadBytes)} download. Lets For you match on synopses, not only tags. Runs on this computer — your list never leaves it.`;

  return (
    <SettingsRow
      stacked={downloading}
      label="On-device taste model"
      hint={error ?? install.error ?? hint}
    >
      {downloading ? (
        <div className="flex items-center gap-3">
          <div className="flex-1">
            <DownloadProgress progress={install.progress} />
          </div>
          <button
            type="button"
            onClick={() => void cancelEmbedderInstall()}
            className="toki-btn h-8"
          >
            Cancel
          </button>
        </div>
      ) : status.installed ? (
        <button
          type="button"
          disabled={removing}
          onClick={() => {
            setRemoving(true);
            setError(null);
            removeEmbedder()
              .catch((e) =>
                setError(e instanceof Error ? e.message : String(e)),
              )
              .finally(() => {
                setRemoving(false);
                refresh();
              });
          }}
          className="toki-btn h-9"
        >
          {removing ? "Removing…" : "Remove"}
        </button>
      ) : (
        <button
          type="button"
          onClick={() => void startEmbedderInstall()}
          className="toki-btn-primary h-9 px-4"
        >
          Download
        </button>
      )}
    </SettingsRow>
  );
}

/** For you, while a scan embeds shows it hasn't seen (the first one takes a minute). */
export function SynopsisProgress({ progress }: { progress: Progress }) {
  return (
    <div className="toki-step-in space-y-2 rounded-lg border border-border bg-surface px-4 py-3">
      <p className="flex items-center gap-2 text-sm text-text-secondary">
        <Loader2 className="size-3.5 animate-spin text-accent" aria-hidden />
        Reading synopses — {progress.done} of {progress.total} shows
      </p>
      <ProgressBar progress={progress} label="Reading synopses" />
      <p className="text-xs text-text-muted">
        Only new shows need this, so later scans are quick.
      </p>
    </div>
  );
}
