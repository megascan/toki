import { useCallback, useState } from "react";
import { useAuth } from "@/lib/auth-context";
import {
  playerProbe,
  type BinStatus,
  type PlayerProbeResult,
} from "@/lib/player/probe";
import { cn } from "@/lib/utils";

function StatusChip({
  label,
  status,
  optional,
}: {
  label: string;
  status: BinStatus | null;
  optional?: boolean;
}) {
  if (!status) {
    return (
      <span
        className="inline-flex items-center gap-1.5 rounded-md border border-border bg-bg px-2.5 py-1 text-xs text-text-muted"
        title="Not probed yet"
      >
        <span className="size-1.5 rounded-full bg-text-muted/50" aria-hidden />
        {label}
        <span className="text-text-muted">—</span>
      </span>
    );
  }

  const ok = status.found;
  const tone = ok
    ? "border-success/30 bg-success/10 text-success"
    : optional
      ? "border-border bg-bg text-text-muted"
      : "border-error/30 bg-error/10 text-error";

  const title = [
    status.path,
    status.version,
    !ok && optional ? "optional" : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <span
      className={cn(
        "inline-flex max-w-full items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs",
        tone,
      )}
      title={title || undefined}
    >
      <span
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          ok ? "bg-success" : optional ? "bg-text-muted/50" : "bg-error",
        )}
        aria-hidden
      />
      <span className="font-medium text-text">{label}</span>
      <span className="truncate text-current/90">
        {ok ? "found" : optional ? "missing (optional)" : "missing"}
      </span>
    </span>
  );
}

function PlayerProbeSection() {
  const [result, setResult] = useState<PlayerProbeResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onProbe = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const next = await playerProbe();
      setResult(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Probe failed");
      setResult(null);
    } finally {
      setBusy(false);
    }
  }, []);

  return (
    <section className="space-y-3 rounded-lg border border-border bg-surface p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-sm font-semibold">Player (ani-cli)</h2>
          <p className="mt-1 text-sm text-text-secondary">
            Toki uses your system{" "}
            <code className="text-text-secondary">ani-cli</code>,{" "}
            <code className="text-text-secondary">mpv</code>, and{" "}
            <code className="text-text-secondary">fzf</code> — nothing is
            vendored. Playback hooks come later; this only checks PATH.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void onProbe()}
          disabled={busy}
          className="shrink-0 rounded-md border border-border bg-bg px-3 py-2 text-sm font-medium hover:bg-surface-hover disabled:opacity-60"
        >
          {busy ? "Probing…" : "Probe"}
        </button>
      </div>

      <div className="flex flex-wrap gap-2" role="list" aria-label="Binary status">
        <StatusChip label="ani-cli" status={result?.aniCli ?? null} />
        <StatusChip label="mpv" status={result?.mpv ?? null} />
        <StatusChip label="fzf" status={result?.fzf ?? null} />
        <StatusChip
          label="ani-skip"
          status={result?.aniSkip ?? null}
          optional
        />
      </div>

      {result ? (
        <p
          className={cn(
            "text-sm",
            result.ready ? "text-success" : "text-text-secondary",
          )}
          role="status"
        >
          {result.ready
            ? "Stack ready — ani-cli, mpv, and fzf found."
            : "Not ready — install missing required tools on PATH (fzf is required even for non-interactive play)."}
        </p>
      ) : (
        <p className="text-sm text-text-muted">
          Run Probe to detect binaries. Browser preview always reports missing.
        </p>
      )}

      {result?.aniCli.path || result?.mpv.path ? (
        <p className="text-xs text-text-muted">
          Paths resolved from PATH
          {result.aniCli.path ? (
            <>
              ; ani-cli:{" "}
              <code className="break-all text-text-secondary">
                {result.aniCli.path}
              </code>
            </>
          ) : null}
          {result.aniCli.version ? (
            <> ({result.aniCli.version})</>
          ) : null}
          . Custom path override can land in a later settings pass.
        </p>
      ) : null}

      {error ? (
        <p className="text-sm text-error" role="alert">
          {error}
        </p>
      ) : null}

      <p className="text-xs text-text-muted">
        Install via your package manager (e.g.{" "}
        <code className="text-text-secondary">ani-cli</code>,{" "}
        <code className="text-text-secondary">mpv</code>,{" "}
        <code className="text-text-secondary">fzf</code>).{" "}
        <code className="text-text-secondary">ani-skip</code> is optional for
        OP/ED skip.
      </p>
    </section>
  );
}

export function SettingsPage() {
  const { viewer, clientId, logout } = useAuth();

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
    <div className="mx-auto max-w-2xl space-y-6 px-6 py-6">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight">Settings</h1>
        <p className="mt-1 text-sm text-text-secondary">
          Account, AniList connection, and system player probe.
        </p>
      </header>

      <section className="space-y-3 rounded-lg border border-border bg-surface p-5">
        <h2 className="text-sm font-semibold">AniList</h2>
        {viewer ? (
          <p className="text-sm text-text-secondary">
            Signed in as <span className="text-text">{viewer.name}</span> (id{" "}
            {viewer.id}).
          </p>
        ) : (
          <p className="text-sm text-text-muted">Not signed in.</p>
        )}
        <p className="text-xs text-text-muted">
          Client ID: {clientId ?? "not set"} · Redirect:{" "}
          <code className="text-text-secondary">toki://auth/callback</code>{" "}
          (pin fallback:{" "}
          <code className="text-text-secondary">
            https://anilist.co/api/v2/oauth/pin
          </code>
          )
        </p>
        {viewer ? (
          <button
            type="button"
            onClick={() => void logout()}
            className="rounded-md border border-border px-3 py-2 text-sm hover:bg-surface-hover"
          >
            Log out
          </button>
        ) : null}
      </section>

      <PlayerProbeSection />

      <section className="space-y-2 rounded-lg border border-border bg-surface p-5">
        <h2 className="text-sm font-semibold">Coming soon</h2>
        <ul className="list-inside list-disc text-sm text-text-muted">
          <li>Play episode via ani-cli</li>
          <li>Pace / binge stretch</li>
          <li>Discovery alerts</li>
        </ul>
      </section>
    </div>
    </div>
  );
}
