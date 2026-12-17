/**
 * Settings → Devices (desktop only): server mode, so phones and tablets on
 * the same network can open Toki in a browser (src-tauri/src/server.rs).
 * Pairing is per profile — the QR code signs a device in as whoever is using
 * Settings right now. Local profiles can't be paired: a phone reads the list
 * from AniList, and a local list never leaves this computer.
 */
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { Check, Copy } from "lucide-react";
import qrcode from "qrcode-generator";
import { FormError, joinIds } from "@/components/FormField";
import { SettingsGroup, SettingsRow, Switch } from "@/components/settings";
import { useAuth } from "@/lib/auth-context";
import { isLocalProfile, profileSeed, useProfiles } from "@/lib/profiles";
import { cn } from "@/lib/utils";

type ServerStatus = {
  enabled: boolean;
  running: boolean;
  port: number;
  address: string | null;
  error: string | null;
};

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke: inv } = await import("@tauri-apps/api/core");
  return inv<T>(cmd, args);
}

/**
 * Desktop window, always mounted: tells the server who uses this Toki, so an
 * unpaired phone can pick a profile and sign in as it (server.rs `claim`).
 */
export function ServerProfilesSync() {
  const profiles = useProfiles();
  useEffect(() => {
    const list = profiles.map((p) => ({
      id: p.id,
      name: p.name,
      avatar: p.avatar,
      local: isLocalProfile(p),
      seed: profileSeed(p.id),
    }));
    void invoke("server_set_profiles", { profiles: list }).catch(() => undefined);
  }, [profiles]);
  return null;
}

export function DevicesSettings() {
  const { activeProfile, isLocal } = useAuth();
  const [status, setStatus] = useState<ServerStatus | null>(null);
  const [portDraft, setPortDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const portHintId = useId();
  const portErrorId = useId();
  const serverErrorId = useId();

  const apply = useCallback(async (enabled: boolean, port?: number) => {
    setBusy(true);
    setError(null);
    try {
      const next = await invoke<ServerStatus>("server_configure", { enabled, port: port ?? null });
      setStatus(next);
      setPortDraft(String(next.port));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    void invoke<ServerStatus>("server_status").then((s) => {
      setStatus(s);
      setPortDraft(String(s.port));
    });
  }, []);

  if (!status) return null;
  const port = Number(portDraft);
  const portValid = Number.isInteger(port) && port >= 1024 && port <= 65535;

  return (
    <>
      <SettingsGroup
        title="Server mode"
        description="Open Toki from a phone or tablet on the same Wi-Fi. Streams still resolve on this computer, so it has to stay on."
      >
        <SettingsRow
          htmlFor="server-mode"
          label="Let other devices open Toki"
          hint={
            status.running
              ? status.address
                ? `Running at ${status.address}`
                : "Running, but this computer doesn't seem to be on a network."
              : "Off. Nothing on your network can reach Toki."
          }
        >
          <Switch
            id="server-mode"
            label="Server mode"
            checked={status.enabled}
            onChange={(on) => void apply(on, status.port)}
          />
        </SettingsRow>
        <SettingsRow
          htmlFor="server-port"
          hintId={portHintId}
          label="Port"
          hint="Valid ports: 1024–65535. If your phone can't connect, allow this TCP port in your firewall (e.g. sudo ufw allow 7330/tcp)."
        >
          <div className="space-y-1.5">
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (portValid) void apply(status.enabled, port);
              }}
            >
              <input
                id="server-port"
                inputMode="numeric"
                value={portDraft}
                onChange={(e) => setPortDraft(e.target.value.replace(/\D/g, "").slice(0, 5))}
                aria-invalid={!portValid || Boolean(error || status.error)}
                aria-describedby={joinIds(
                  portHintId,
                  !portValid && portErrorId,
                  (error || status.error) && serverErrorId,
                )}
                className={cn("toki-field h-8 w-24 font-mono text-xs tabular-nums", !portValid && "border-error")}
              />
              <button type="submit" disabled={busy || !portValid || port === status.port} className="toki-btn h-8 text-xs">
                Save
              </button>
            </form>
            {!portValid ? <FormError id={portErrorId}>Enter a port between 1024 and 65535.</FormError> : null}
          </div>
        </SettingsRow>
        {status.error || error ? (
          <FormError id={serverErrorId} className="px-4 py-3 text-sm">
            {error ?? status.error}
          </FormError>
        ) : null}
      </SettingsGroup>

      {status.running && status.address && activeProfile ? (
        isLocal ? (
          <SettingsGroup title="Pair a phone">
            <SettingsRow
              label={`${activeProfile.name} is a local profile`}
              hint="Its list stays on this computer, so phones can't open it. Pair from an AniList profile, or move this one to AniList in Settings → Account."
            />
          </SettingsGroup>
        ) : (
          <PairGroup profile={activeProfile} />
        )
      ) : null}
    </>
  );
}

function PairGroup({ profile }: { profile: { id: number; name: string; avatar: string | null } }) {
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [generation, setGeneration] = useState(0);

  useEffect(() => {
    let cancelled = false;
    invoke<{ url: string }>("server_pair", {
      profile: { id: profile.id, name: profile.name, avatar: profile.avatar },
      seed: profileSeed(profile.id),
    })
      .then((r) => !cancelled && setUrl(r.url))
      .catch((e: unknown) => !cancelled && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      cancelled = true;
    };
  }, [profile.id, profile.name, profile.avatar, generation]);

  async function unlink() {
    if (!window.confirm(`Sign out every phone and tablet paired as ${profile.name}? They'll need the new QR code.`)) return;
    try {
      await invoke("server_unpair", { profileId: profile.id });
      setUrl(null);
      setGeneration((g) => g + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <SettingsGroup
      title={`Pair a phone as ${profile.name}`}
      description="Scan with the phone's camera. Anyone with this code can use Toki as you — like handing them your sign-in."
    >
      <div className="flex flex-col items-center gap-5 px-4 py-5 sm:flex-row sm:items-start">
        {url ? <QrCode text={url} /> : <div className="size-44 shrink-0 rounded-lg bg-surface-active" aria-hidden />}
        <ol className="min-w-0 flex-1 list-decimal space-y-2 pl-4 text-sm text-text-secondary marker:text-text-muted">
          <li>Connect the phone to the same Wi-Fi as this computer.</li>
          <li>Scan the code, or open the link below on the phone.</li>
          <li>
            Add it to the home screen when Toki suggests it — it opens like an app, already signed in.
          </li>
        </ol>
      </div>
      {url ? (
        <SettingsRow label="Pairing link" hint={<code className="break-all text-text-secondary">{url}</code>}>
          <button
            type="button"
            onClick={() =>
              void navigator.clipboard.writeText(url).then(() => {
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1500);
              })
            }
            className="toki-btn inline-flex h-8 items-center gap-1.5 text-xs"
          >
            {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
            {copied ? "Copied" : "Copy"}
          </button>
        </SettingsRow>
      ) : null}
      <SettingsRow label="Unlink devices" hint={`Signs out every device paired as ${profile.name} and makes a new code.`}>
        <button
          type="button"
          onClick={() => void unlink()}
          className="toki-btn h-8 text-xs hover:border-error/40 hover:text-error"
        >
          Unlink
        </button>
      </SettingsRow>
      {error ? (
        <p className="px-4 py-3 text-sm text-error" role="alert">
          {error}
        </p>
      ) : null}
    </SettingsGroup>
  );
}

/** Dark modules on white, with a quiet zone — what phone cameras read best. */
function QrCode({ text }: { text: string }) {
  const { size, path } = useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    const n = qr.getModuleCount();
    let d = "";
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
    return { size: n, path: d };
  }, [text]);
  const quiet = 3;
  return (
    <svg
      viewBox={`${-quiet} ${-quiet} ${size + quiet * 2} ${size + quiet * 2}`}
      className="size-44 shrink-0 rounded-lg bg-white"
      shapeRendering="crispEdges"
      role="img"
      aria-label="Pairing QR code"
    >
      <path d={path} fill="#111016" />
    </svg>
  );
}
