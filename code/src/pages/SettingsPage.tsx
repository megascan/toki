import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { Check, Compass, Eye, HardDrive, Info, MonitorPlay, Smartphone, UserRound, type LucideIcon } from "lucide-react";
import { ANILIST_CLIENT_ID, ANILIST_REDIRECT_URI } from "@/lib/anilist/auth";
import { useAuth } from "@/lib/auth-context";
import { CODEC_HELP_EVENT } from "@/components/CodecSetupModal";
import { DevicesSettings } from "@/components/DevicesSettings";
import { DiscoverySettings } from "@/components/DiscoverySettings";
import { ListDataSettings } from "@/components/ListTransfer";
import { WatchPrefsFields } from "@/components/WatchPrefsFields";
import { SettingsGroup, SettingsRow, Switch } from "@/components/settings";
import { PageHeader } from "@/components/PageHeader";
import { PinField } from "@/components/PinField";
import { webviewCanPlayStreams } from "@/lib/codecs";
import { setPrefs, usePrefs, type ToastTiming } from "@/lib/prefs";
import { MAX_NAME_LENGTH, PIN_LENGTH, renameProfile, setProfilePin, verifyProfilePin } from "@/lib/profiles";
import {
  getPlayerSettings,
  playerProbe,
  setPlayerSettings,
  type BinStatus,
  type PlayerProbeResult,
} from "@/lib/player/api";
import { inRemote, unpairThisDevice } from "@/lib/remote";
import { inTauri } from "@/lib/secrets";
import { cn } from "@/lib/utils";
import { clearImageCache, imageCacheStats, type ImageCacheStats } from "@/lib/images";
import { clearQueryCache, queryCacheBytes } from "@/lib/query-cache";
import { Img } from "@/components/Img";

const TABS = [
  { id: "account", label: "Account", icon: UserRound, blurb: "Your profile, your list's data, profile lock, and who else uses this Toki." },
  { id: "watching", label: "Watching", icon: Eye, blurb: "What you watch, how it sounds, and how titles read." },
  { id: "player", label: "Player", icon: MonitorPlay, blurb: "The ani-cli stack Toki finds streams with, and in-app playback." },
  { id: "discovery", label: "Discovery", icon: Compass, blurb: "How For you builds your taste profile and picks new shows." },
  { id: "devices", label: "Devices", icon: Smartphone, blurb: "Open Toki from your phone or tablet, over your home network." },
  { id: "about", label: "About", icon: Info, blurb: "Version, setup, and what's coming." },
] as const satisfies readonly { id: string; label: string; icon: LucideIcon; blurb: string }[];

export type SettingsTab = (typeof TABS)[number]["id"];
export type SettingsSearch = { tab?: SettingsTab };

export function parseSettingsSearch(search: Record<string, unknown>): SettingsSearch {
  const tab = TABS.find((t) => t.id === search.tab);
  return { tab: tab?.id };
}

/** Tabs that configure this computer (system tools, the LAN server) — not shown on a paired phone. */
const DESKTOP_TABS: readonly SettingsTab[] = ["player", "devices"];

export function SettingsPage() {
  const { tab = "account" } = useSearch({ from: "/authed/settings" });
  const navigate = useNavigate({ from: "/settings" });
  const [tabs] = useState(() => (inRemote() ? TABS.filter((t) => !DESKTOP_TABS.includes(t.id)) : TABS));
  const active = tabs.find((t) => t.id === tab) ?? tabs[0];

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-5xl space-y-6 px-6 py-6 @5xl:px-8">
        <PageHeader title="Settings" />

        <div className="flex flex-col gap-6 @3xl:flex-row @3xl:items-start @3xl:gap-10">
          <nav
            aria-label="Settings sections"
            role="tablist"
            className="toki-shelf -mx-1 flex gap-1 overflow-x-auto px-1 @3xl:sticky @3xl:top-0 @3xl:mx-0 @3xl:w-48 @3xl:shrink-0 @3xl:flex-col @3xl:overflow-visible @3xl:px-0"
          >
            {tabs.map(({ id, label, icon: Icon }) => {
              const selected = id === active.id;
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  id={`settings-tab-${id}`}
                  aria-selected={selected}
                  aria-controls="settings-panel"
                  onClick={() => void navigate({ search: { tab: id }, replace: true })}
                  className={cn(
                    "flex h-9 shrink-0 items-center gap-3 rounded-md px-3 text-sm font-medium transition-colors duration-150",
                    selected
                      ? "bg-accent/10 text-accent"
                      : "text-text-secondary hover:bg-surface-hover hover:text-text",
                  )}
                >
                  <Icon className={cn("size-4 shrink-0", selected ? "text-accent" : "text-text-muted")} aria-hidden />
                  {label}
                </button>
              );
            })}
          </nav>

          <div
            key={active.id}
            id="settings-panel"
            role="tabpanel"
            aria-labelledby={`settings-tab-${active.id}`}
            className="toki-step-in min-w-0 max-w-2xl flex-1 space-y-8"
          >
            <header>
              <h2 className="text-lg font-semibold text-text">{active.label}</h2>
              <p className="mt-0.5 text-sm text-text-secondary">{active.blurb}</p>
            </header>
            {active.id === "account" ? <AccountTab /> : null}
            {active.id === "watching" ? <WatchingTab /> : null}
            {active.id === "player" ? <PlayerTab /> : null}
            {active.id === "discovery" ? <DiscoverySettings /> : null}
            {active.id === "devices" ? <DevicesSettings /> : null}
            {active.id === "about" ? <AboutTab /> : null}
          </div>
        </div>
      </div>
    </div>
  );
}

// ─── Storage (About) ────────────────────────────────────────────────────────

function formatBytes(n: number): string {
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

/** What Toki keeps on disk so pages open instantly (and offline), with a way to clear each. */
function StorageGroup() {
  const desktop = inTauri();
  const [images, setImages] = useState<ImageCacheStats | null>(null);
  const [data, setData] = useState<number | null>(null);
  const [busy, setBusy] = useState<"images" | "data" | null>(null);

  const refresh = useCallback(() => {
    if (desktop) void imageCacheStats().then(setImages).catch(() => setImages(null));
    void queryCacheBytes().then(setData).catch(() => setData(null));
  }, [desktop]);
  useEffect(refresh, [refresh]);

  async function clear(kind: "images" | "data") {
    setBusy(kind);
    try {
      await (kind === "images" ? clearImageCache() : clearQueryCache());
    } finally {
      setBusy(null);
      refresh();
    }
  }

  const clearButton = (kind: "images" | "data", empty: boolean) => (
    <button
      type="button"
      onClick={() => void clear(kind)}
      disabled={busy !== null || empty}
      className="toki-btn inline-flex h-8 items-center text-xs"
    >
      {busy === kind ? "Clearing…" : "Clear"}
    </button>
  );

  return (
    <SettingsGroup
      title="Storage"
      description="Toki keeps artwork and the shows you've opened on this computer, so pages load instantly and still work offline. Clearing is safe — anything you need downloads again."
    >
      {desktop ? (
        <SettingsRow
          label="Artwork"
          hint={
            images
              ? `${images.files.toLocaleString()} images · ${formatBytes(images.bytes)} of ${formatBytes(images.maxBytes)} (oldest are removed past that)`
              : "Covers, banners and avatars."
          }
        >
          {clearButton("images", !images?.files)}
        </SettingsRow>
      ) : null}
      <SettingsRow
        label="Show & search data"
        hint={data != null ? `${formatBytes(data)} · kept up to 7 days, refreshed when you open it` : "Show pages, search results and categories."}
      >
        {clearButton("data", !data)}
      </SettingsRow>
    </SettingsGroup>
  );
}

// ─── Account ────────────────────────────────────────────────────────────────

function AccountTab() {
  const { activeProfile, profiles, removeProfile, isLocal } = useAuth();

  return (
    <>
      {isLocal ? <LocalProfileGroup /> : <AniListAccountGroup />}

      <ListDataSettings />

      {activeProfile && inRemote() ? (
        <SettingsGroup title="This device">
          <SettingsRow
            label="Paired with Toki on your computer"
            hint="Profiles, sign-in and the profile lock are managed there."
          >
            <button
              type="button"
              onClick={() => {
                unpairThisDevice();
                window.location.replace("/");
              }}
              className="toki-btn h-8 text-xs hover:border-error/40 hover:text-error"
            >
              Unpair
            </button>
          </SettingsRow>
        </SettingsGroup>
      ) : activeProfile ? (
        <SettingsGroup title="Profiles">
          <SettingsRow
            label={profiles.length > 1 ? `${profiles.length} profiles on this Toki` : "Share this Toki"}
            hint={
              profiles.length > 1
                ? "Each has its own list, picks and preferences."
                : "Add a profile for someone else — with their own AniList, or kept on this computer."
            }
          >
            <Link to="/profiles" className="toki-btn inline-flex h-8 items-center text-xs">
              {profiles.length > 1 ? "Switch profile" : "Add a profile"}
            </Link>
          </SettingsRow>
          {isLocal ? (
            <DeleteLocalRow name={activeProfile.name} onDelete={() => removeProfile(activeProfile.id)} />
          ) : (
            <SettingsRow
              label="Sign out"
              hint="Removes your profile from this computer. Your AniList list stays as it is."
            >
              <button
                type="button"
                onClick={() => void removeProfile(activeProfile.id)}
                className="toki-btn h-8 text-xs hover:border-error/40 hover:text-error"
              >
                Sign out
              </button>
            </SettingsRow>
          )}
        </SettingsGroup>
      ) : null}

      {inRemote() ? null : <ProfileLockGroup />}
    </>
  );
}

function AniListAccountGroup() {
  const { viewer } = useAuth();
  const avatar = viewer?.avatar.large ?? viewer?.avatar.medium ?? null;
  return (
    <SettingsGroup title="AniList">
      <div className="flex items-center gap-4 px-4 py-4">
        {avatar ? (
          <Img src={avatar} fade={false} className="size-14 shrink-0 rounded-lg object-cover" />
        ) : (
          <div className="flex size-14 shrink-0 items-center justify-center rounded-lg bg-surface-active text-lg font-semibold text-text-secondary">
            {viewer?.name.slice(0, 1) ?? "?"}
          </div>
        )}
        <div className="min-w-0 flex-1">
          {viewer ? (
            <>
              <div className="truncate text-base font-semibold text-text">{viewer.name}</div>
              <div className="text-xs text-text-muted">Signed in with AniList · user {viewer.id}</div>
            </>
          ) : (
            <div className="text-sm text-text-muted">Not signed in.</div>
          )}
        </div>
        {viewer ? (
          <a
            href={`https://anilist.co/user/${encodeURIComponent(viewer.name)}`}
            target="_blank"
            rel="noreferrer"
            className="toki-btn h-8 shrink-0 text-xs"
          >
            View on AniList
          </a>
        ) : null}
      </div>
    </SettingsGroup>
  );
}

/** A local profile: its name (editable) and what "local" means. */
function LocalProfileGroup() {
  const { activeProfile } = useAuth();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  if (!activeProfile) return null;

  return (
    <SettingsGroup title="Local profile">
      <div className="flex flex-wrap items-center gap-4 px-4 py-4">
        <div className="flex size-14 shrink-0 items-center justify-center rounded-lg bg-surface-active text-lg font-semibold uppercase text-text-secondary">
          {activeProfile.name.slice(0, 1)}
        </div>
        {editing ? (
          <form
            className="flex min-w-0 flex-1 flex-wrap gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              renameProfile(activeProfile.id, draft);
              setEditing(false);
            }}
          >
            <input
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              maxLength={MAX_NAME_LENGTH}
              autoFocus
              aria-label="Profile name"
              className="toki-field h-9 min-w-0 flex-1"
            />
            <button type="submit" disabled={!draft.trim()} className="toki-btn-primary h-9 text-xs">
              Save
            </button>
            <button type="button" onClick={() => setEditing(false)} className="toki-btn h-9 text-xs">
              Cancel
            </button>
          </form>
        ) : (
          <>
            <div className="min-w-0 flex-1">
              <div className="truncate text-base font-semibold text-text">{activeProfile.name}</div>
              <div className="flex items-center gap-1.5 text-xs text-text-muted">
                <HardDrive className="size-3" aria-hidden />
                Saved on this computer only · no account, no sync
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                setDraft(activeProfile.name);
                setEditing(true);
              }}
              className="toki-btn h-8 shrink-0 text-xs"
            >
              Rename
            </button>
          </>
        )}
      </div>
      <p className="px-4 py-3 text-xs text-text-muted">
        Your list, scores, notes and progress never leave this computer, and nothing identifies you to anyone. Show
        details and artwork are looked up in AniList's public catalogue without signing in — the same as browsing
        anilist.co logged out. Playback still finds streams through ani-cli.
      </p>
    </SettingsGroup>
  );
}

/** Deleting a local profile deletes the only copy of its list: confirm first. */
function DeleteLocalRow({ name, onDelete }: { name: string; onDelete: () => Promise<void> }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <SettingsRow
      label="Delete this profile"
      hint={
        confirming
          ? `This deletes ${name}'s list from this computer for good. Export a backup above first if you want to keep it.`
          : "Removes the profile and its list from this computer."
      }
    >
      {confirming ? (
        <div className="flex gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setBusy(true);
              void onDelete().finally(() => setBusy(false));
            }}
            className="toki-btn h-8 border-error/40 text-xs text-error"
          >
            Delete for good
          </button>
          <button type="button" onClick={() => setConfirming(false)} disabled={busy} className="toki-btn h-8 text-xs">
            Cancel
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setConfirming(true)}
          className="toki-btn h-8 text-xs hover:border-error/40 hover:text-error"
        >
          Delete…
        </button>
      )}
    </SettingsRow>
  );
}

type LockStep =
  | { kind: "idle" }
  /** Changing or removing an existing PIN starts by proving you know it. */
  | { kind: "current"; then: "change" | "remove" }
  | { kind: "new" }
  | { kind: "confirm"; first: string };

/** Optional profile PIN (lib/profiles.ts): a household lock on "Who's watching?". */
function ProfileLockGroup() {
  const { activeProfile, isLocal } = useAuth();
  const [step, setStep] = useState<LockStep>({ kind: "idle" });
  const [pin, setPin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  if (!activeProfile) return null;
  const id = activeProfile.id;
  const locked = Boolean(activeProfile.pin);

  const go = (next: LockStep) => {
    setStep(next);
    setPin("");
    setError(null);
    setNotice(null);
  };

  async function onComplete(value: string) {
    if (step.kind === "current") {
      const res = await verifyProfilePin(id, value);
      if (!res.ok) {
        setPin("");
        setError(res.retryInMs > 0 ? `Too many tries. Wait ${Math.ceil(res.retryInMs / 1000)} seconds.` : "That's not your current PIN.");
        return;
      }
      if (step.then === "remove") {
        await setProfilePin(id, null);
        go({ kind: "idle" });
        setNotice("PIN removed. Anyone can open your profile now.");
      } else go({ kind: "new" });
    } else if (step.kind === "new") {
      go({ kind: "confirm", first: value });
    } else if (step.kind === "confirm") {
      if (value !== step.first) {
        go({ kind: "new" });
        setError("Those didn't match. Pick your PIN again.");
        return;
      }
      await setProfilePin(id, value);
      go({ kind: "idle" });
      setNotice("PIN saved. Toki asks for it when someone picks your profile.");
    }
  }

  const prompt =
    step.kind === "current"
      ? "Enter your current PIN"
      : step.kind === "new"
        ? `Choose a ${PIN_LENGTH}-digit PIN`
        : step.kind === "confirm"
          ? "Enter it once more"
          : null;

  return (
    <SettingsGroup
      title="Profile lock"
      description={
        isLocal
          ? "Keeps housemates out of your list and picks. It doesn't protect against someone who can use your computer account. A local profile has no account to reset a forgotten PIN with — so pick one you'll remember."
          : "Keeps housemates out of your list and picks. It doesn't protect against someone who can use your computer account. Forgot it? Sign in with your AniList again from the PIN screen."
      }
    >
      <SettingsRow
        label={locked ? "PIN is on" : "Require a PIN"}
        hint={
          locked
            ? "Your profile asks for a PIN when someone picks it on Who's watching?."
            : `Ask for a ${PIN_LENGTH}-digit PIN when someone picks your profile on Who's watching?.`
        }
      >
        {prompt ? null : locked ? (
          <div className="flex gap-2">
            <button type="button" onClick={() => go({ kind: "current", then: "change" })} className="toki-btn h-8 text-xs">
              Change PIN
            </button>
            <button type="button" onClick={() => go({ kind: "current", then: "remove" })} className="toki-btn h-8 text-xs">
              Remove PIN
            </button>
          </div>
        ) : (
          <button type="button" onClick={() => go({ kind: "new" })} className="toki-btn h-8 text-xs">
            Set a PIN
          </button>
        )}
      </SettingsRow>
      {prompt ? (
        <div className="space-y-3 px-4 py-4">
          <p className="text-sm text-text">{prompt}</p>
          <PinField
            key={step.kind}
            label={prompt}
            value={pin}
            onChange={(v) => {
              setPin(v);
              setError(null);
            }}
            onComplete={(v) => void onComplete(v)}
            invalid={Boolean(error)}
            autoFocus
          />
          {error ? <p className="text-sm text-error" role="alert">{error}</p> : null}
          <button type="button" onClick={() => go({ kind: "idle" })} className="toki-btn h-8 text-xs">
            Cancel
          </button>
        </div>
      ) : notice ? (
        <p className="px-4 py-3 text-sm text-success" role="status">{notice}</p>
      ) : null}
    </SettingsGroup>
  );
}

// ─── Watching ───────────────────────────────────────────────────────────────

const TOAST_TIMING_OPTIONS: { key: ToastTiming; label: string; hint: string }[] = [
  { key: "default", label: "Default", hint: "3.5s, or 6s with Undo" },
  { key: "extended", label: "Extended (10x)", hint: "35s, or 60s with Undo" },
  { key: "persistent", label: "Stay until dismissed", hint: "Never auto-dismisses" },
];

/** Same controls as onboarding; saves on every change. */
function WatchingTab() {
  const prefs = usePrefs();
  return (
    <>
      <SettingsGroup description="Formats shape what For you and Outside your usual recommend. Audio is the default for Play — each show can override it. Saved as you change them.">
        <div className="p-4">
          <WatchPrefsFields value={prefs} onChange={(next) => setPrefs(next)} />
        </div>
      </SettingsGroup>
      <SettingsGroup
        title="Notifications"
        description="How long confirmation toasts stay on screen. Hovering or focusing a toast always pauses its timer."
      >
        <div className="p-4">
          <fieldset className="space-y-2">
            <legend className="toki-label mb-2">Notification timing</legend>
            <div className="grid gap-2 sm:grid-cols-3" role="radiogroup" aria-label="Notification timing">
              {TOAST_TIMING_OPTIONS.map(({ key, label, hint }) => {
                const selected = prefs.toastTiming === key;
                return (
                  <button
                    key={key}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    onClick={() => setPrefs({ toastTiming: key })}
                    className={cn(
                      "relative flex items-start gap-3 rounded-lg border bg-surface p-3 text-left transition-colors duration-150 hover:bg-surface-hover focus-visible:outline-2",
                      selected ? "border-accent/60 bg-accent/5 hover:bg-accent/10" : "border-border",
                    )}
                  >
                    <span className="min-w-0">
                      <span className="block text-sm font-medium text-text">{label}</span>
                      <span className="block text-xs text-text-muted">{hint}</span>
                    </span>
                    <span
                      className={cn(
                        "ml-auto flex size-4 shrink-0 items-center justify-center rounded-full transition-colors",
                        selected ? "bg-accent text-accent-fg" : "border border-border",
                      )}
                      aria-hidden
                    >
                      {selected ? <Check className="size-3" strokeWidth={3} /> : null}
                    </span>
                  </button>
                );
              })}
            </div>
          </fieldset>
        </div>
      </SettingsGroup>
    </>
  );
}

// ─── Player ─────────────────────────────────────────────────────────────────

const TOOLS: { key: "aniCli" | "mpv" | "fzf" | "aniSkip"; label: string; hint: string; optional?: boolean }[] = [
  { key: "aniCli", label: "ani-cli", hint: "Finds the stream for each episode." },
  { key: "mpv", label: "mpv", hint: "External player, when you choose Play in mpv." },
  { key: "fzf", label: "fzf", hint: "Required by ani-cli, even when Toki drives it." },
  { key: "aniSkip", label: "ani-skip", hint: "OP/ED skipping in mpv.", optional: true },
];

function PlayerTab() {
  const [result, setResult] = useState<PlayerProbeResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [aniCliPath, setAniCliPath] = useState("");
  const [savedPath, setSavedPath] = useState("");

  const onProbe = useCallback(async (path?: string) => {
    setBusy(true);
    setError(null);
    try {
      setResult(await playerProbe(path || undefined));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Probe failed");
      setResult(null);
    } finally {
      setBusy(false);
    }
  }, []);

  // Load the saved path, then check the stack straight away.
  useEffect(() => {
    void getPlayerSettings().then((s) => {
      const path = s.aniCliPath ?? "";
      setAniCliPath(path);
      setSavedPath(path);
      void onProbe(path);
    });
  }, [onProbe]);

  const onSavePath = useCallback(async () => {
    const trimmed = aniCliPath.trim();
    try {
      await setPlayerSettings({ aniCliPath: trimmed || undefined });
      setSavedPath(trimmed);
      await onProbe(trimmed);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save ani-cli path");
    }
  }, [aniCliPath, onProbe]);

  return (
    <>
      <SettingsGroup
        title="Tools"
        description="Toki uses your system's ani-cli, mpv and fzf — nothing is vendored. Install them with your package manager."
        actions={
          <button type="button" onClick={() => void onProbe(savedPath)} disabled={busy} className="toki-btn h-7 px-2.5 text-xs">
            {busy ? "Checking…" : "Check again"}
          </button>
        }
      >
        {TOOLS.map(({ key, label, hint, optional }) => (
          <SettingsRow key={key} label={<code className="font-mono text-[13px]">{label}</code>} hint={hint}>
            <ToolStatus status={result?.[key] ?? null} optional={optional} busy={busy} />
          </SettingsRow>
        ))}
        {result ? (
          <p className={cn("px-4 py-3 text-xs", result.ready ? "text-success" : "text-warning")} role="status">
            {result.ready
              ? "Ready — ani-cli, mpv and fzf found."
              : inTauri()
                ? "Not ready — install the missing required tools on your PATH."
                : "The browser preview can't see system tools; run the desktop app."}
          </p>
        ) : null}
      </SettingsGroup>

      <SettingsGroup title="ani-cli location">
        <SettingsRow
          stacked
          htmlFor="ani-cli-path"
          label="Custom path"
          hint={
            result?.aniCli.path ? (
              <>
                Using <code className="break-all text-text-secondary">{result.aniCli.path}</code>
                {savedPath ? " (custom path)" : " (from PATH)"}. Leave blank to find it on PATH.
              </>
            ) : (
              "Leave blank to find it on PATH."
            )
          }
        >
          <form
            className="flex flex-wrap gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void onSavePath();
            }}
          >
            <input
              id="ani-cli-path"
              value={aniCliPath}
              onChange={(e) => setAniCliPath(e.target.value)}
              placeholder="/usr/bin/ani-cli"
              spellCheck={false}
              className="toki-field h-9 min-w-0 flex-1 font-mono text-xs"
            />
            <button type="submit" disabled={busy || aniCliPath.trim() === savedPath} className="toki-btn h-9">
              Save
            </button>
          </form>
        </SettingsRow>
        {error ? (
          <p className="px-4 py-3 text-sm text-error" role="alert">
            {error}
          </p>
        ) : null}
      </SettingsGroup>

      <InAppPlaybackGroup />
    </>
  );
}

function ToolStatus({ status, optional, busy }: { status: BinStatus | null; optional?: boolean; busy: boolean }) {
  if (!status) return <StatusPill tone="idle">{busy ? "Checking…" : "Unknown"}</StatusPill>;
  if (status.found) {
    return (
      <StatusPill tone="ok" title={[status.path, status.version].filter(Boolean).join(" · ") || undefined}>
        {status.version ? `Found · ${status.version}` : "Found"}
      </StatusPill>
    );
  }
  return <StatusPill tone={optional ? "idle" : "error"}>{optional ? "Not installed (optional)" : "Missing"}</StatusPill>;
}

function StatusPill({ tone, title, children }: { tone: "ok" | "error" | "idle"; title?: string; children: ReactNode }) {
  return (
    <span
      title={title}
      className={cn(
        "inline-flex max-w-[16rem] items-center gap-1.5 rounded-md border px-2 py-1 text-xs",
        tone === "ok" && "border-success/30 bg-success/10 text-success",
        tone === "error" && "border-error/30 bg-error/10 text-error",
        tone === "idle" && "border-border bg-bg text-text-muted",
      )}
    >
      <span
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          tone === "ok" ? "bg-success" : tone === "error" ? "bg-error" : "bg-text-muted/50",
        )}
        aria-hidden
      />
      <span className="truncate">{children}</span>
    </span>
  );
}

function InAppPlaybackGroup() {
  // WebKitGTK reads its codecs once at launch, so this is fixed for the session.
  const [canPlay] = useState(webviewCanPlayStreams);
  const { pauseOnBlur } = usePrefs();
  return (
    <SettingsGroup title="In-app playback">
      <SettingsRow
        label="Pause when unfocused"
        hint="Pauses the video when you switch to another window, and resumes when you come back. Picture in picture keeps playing."
      >
        <Switch
          checked={pauseOnBlur}
          onChange={(on) => setPrefs({ pauseOnBlur: on })}
          label="Pause when unfocused"
        />
      </SettingsRow>
      <SettingsRow
        label="Video codecs"
        hint={
          canPlay
            ? "This window can decode provider streams (H.264 + AAC)."
            : "This window can't decode provider streams yet — usually missing GStreamer plugins on Linux."
        }
      >
        {canPlay ? (
          <StatusPill tone="ok">Ready</StatusPill>
        ) : (
          <button
            type="button"
            onClick={() => window.dispatchEvent(new Event(CODEC_HELP_EVENT))}
            className="toki-btn-primary h-8 text-xs"
          >
            Fix it
          </button>
        )}
      </SettingsRow>
    </SettingsGroup>
  );
}

// ─── About ──────────────────────────────────────────────────────────────────

function useAppVersion(): string | null {
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    if (!inTauri()) return;
    void import("@tauri-apps/api/app")
      .then(({ getVersion }) => getVersion())
      .then(setVersion)
      .catch(() => undefined);
  }, []);
  return version;
}

function AboutTab() {
  const version = useAppVersion();
  return (
    <>
      <SettingsGroup title="Toki">
        <SettingsRow label="Version" hint="A personal anime tracker on top of AniList, with a built-in player.">
          <span className="font-mono text-xs text-text-secondary">{version ? `v${version}` : "dev"}</span>
        </SettingsRow>
        <SettingsRow label="Setup" hint="Walk through all of Toki's setup steps again.">
          <Link to="/setup" search={{ all: true, from: "/settings" }} className="toki-btn inline-flex h-8 items-center text-xs">
            Run setup again
          </Link>
        </SettingsRow>
      </SettingsGroup>

      <StorageGroup />

      <SettingsGroup title="AniList connection">
        <SettingsRow label="Client ID">
          <code className="font-mono text-xs text-text-secondary">{ANILIST_CLIENT_ID}</code>
        </SettingsRow>
        <SettingsRow label="Redirect URI">
          <code className="break-all font-mono text-xs text-text-secondary">{ANILIST_REDIRECT_URI}</code>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Coming soon">
        <SettingsRow label="Pace / binge stretch" />
        <SettingsRow label="Episode release notifications" />
      </SettingsGroup>
    </>
  );
}
