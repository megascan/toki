/**
 * "Who's watching?" — pick a profile, add one, or manage them. Shown on launch
 * when more than one person uses this Toki, and from the sidebar's switch
 * button. A profile is an AniList account, or a local one (lib/profiles.ts).
 */
import { useEffect, useRef, useState, type Ref } from "react";
import { useNavigate } from "@tanstack/react-router";
import { Check, HardDrive, Lock, Pencil, Plus, X } from "lucide-react";
import tokiMark from "@/assets/toki.svg";
import { PinField } from "@/components/PinField";
import { useAuth } from "@/lib/auth-context";
import { isModalOpen, useFocusRestore, useInlineFlowFocus } from "@/lib/focus";
import { isLocalProfile, verifyProfilePin, type Profile } from "@/lib/profiles";
import { inRemote } from "@/lib/remote";
import { cn } from "@/lib/utils";
import { GhostButton, InlineError, PrimaryButton, SecondaryButton } from "./onboarding/ui";
import { Img } from "@/components/Img";

export function ProfilesPage() {
  const { profiles, activeProfile, switchProfile, removeProfile } = useAuth();
  const navigate = useNavigate();
  const [managing, setManaging] = useState(false);
  const [confirming, setConfirming] = useState<Profile | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A locked profile asks for its PIN first — to open it, or to remove it.
  const [unlocking, setUnlocking] = useState<{ profile: Profile; then: "open" | "remove" } | null>(null);
  const tileRefs = useRef(new Map<number, HTMLButtonElement>());
  const lastProfileIdRef = useRef<number | null>(null);
  const lastProfileIndexRef = useRef(0);
  const cancelRemoveRef = useRef<HTMLButtonElement>(null);
  const manageBtnRef = useRef<HTMLButtonElement>(null);

  function getTileFallback(): HTMLElement | null {
    const id = lastProfileIdRef.current;
    if (id != null) {
      const exact = tileRefs.current.get(id);
      if (exact?.isConnected) return exact;
    }
    if (profiles.length > 0) {
      const idx = Math.min(lastProfileIndexRef.current, profiles.length - 1);
      const next = tileRefs.current.get(profiles[idx].id);
      if (next?.isConnected) return next;
    }
    return manageBtnRef.current;
  }

  useInlineFlowFocus(Boolean(confirming), {
    onDismiss: () => setConfirming(null),
    initialFocusRef: cancelRemoveRef,
    getFallbackFocus: getTileFallback,
    fallbackFocusRef: manageBtnRef,
    disabled: busy,
  });

  useFocusRestore(Boolean(unlocking), {
    getFallbackFocus: getTileFallback,
    fallbackFocusRef: manageBtnRef,
    // When unlocking succeeds into the removal confirmation, let the alertdialog take focus.
    restoreOnClose: !confirming,
  });

  function onTile(p: Profile) {
    setError(null);
    lastProfileIdRef.current = p.id;
    lastProfileIndexRef.current = Math.max(0, profiles.findIndex((item) => item.id === p.id));
    if (managing) {
      if (p.pin) setUnlocking({ profile: p, then: "remove" });
      else setConfirming(p);
      return;
    }
    // A fresh AniList sign-in proves who it is — no PIN needed on top.
    if (p.pin && !p.signedOut && p.id !== activeProfile?.id) setUnlocking({ profile: p, then: "open" });
    else void pick(p);
  }

  async function pick(p: Profile) {
    setError(null);
    if (p.signedOut) {
      void navigate({ to: "/profiles/add", search: { reauth: p.id } });
      return;
    }
    setBusy(true);
    try {
      if (await switchProfile(p.id)) void navigate({ to: "/" });
      else void navigate({ to: "/profiles/add", search: { reauth: p.id } });
    } finally {
      setBusy(false);
    }
  }

  async function remove(p: Profile) {
    setBusy(true);
    setError(null);
    try {
      await removeProfile(p.id);
      setConfirming(null);
      if (profiles.length <= 1) void navigate({ to: "/login" });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't remove that profile.");
    } finally {
      setBusy(false);
    }
  }

  if (unlocking) {
    const { profile, then } = unlocking;
    return (
      <PinPrompt
        profile={profile}
        purpose={then}
        onUnlocked={() => {
          setUnlocking(null);
          if (then === "open") void pick(profile);
          else setConfirming(profile);
        }}
        onCancel={() => setUnlocking(null)}
        onForgot={
          isLocalProfile(profile)
            ? undefined
            : () => void navigate({ to: "/profiles/add", search: { reauth: profile.id, resetPin: true } })
        }
      />
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col items-center overflow-y-auto bg-bg px-6 py-10 text-text">
      <img src={tokiMark} alt="" draggable={false} className="size-8" />
      <main className="toki-step-in flex w-full max-w-3xl flex-1 flex-col items-center justify-center gap-10 py-10">
        <h1 className="text-[28px] font-semibold tracking-tight">{managing ? "Manage profiles" : "Who's watching?"}</h1>

        <ul className="flex flex-wrap justify-center gap-6">
          {profiles.map((p) => (
            <li key={p.id}>
              <ProfileTile
                profile={p}
                active={p.id === activeProfile?.id}
                managing={managing}
                disabled={busy}
                buttonRef={(el) => {
                  if (el) tileRefs.current.set(p.id, el);
                  else tileRefs.current.delete(p.id);
                }}
                onClick={() => onTile(p)}
              />
            </li>
          ))}
          {/* A paired phone is one person; new profiles sign in on the computer. */}
          {!managing && !inRemote() ? (
            <li>
              <button
                type="button"
                onClick={() => void navigate({ to: "/profiles/add" })}
                className="group flex w-28 flex-col items-center gap-3 rounded-lg"
              >
                <span className="flex size-28 items-center justify-center rounded-lg border border-dashed border-border text-text-muted transition-colors group-hover:border-accent/60 group-hover:text-accent group-focus-visible:ring-2 group-focus-visible:ring-accent">
                  <Plus className="size-8" aria-hidden />
                </span>
                <span className="text-sm text-text-secondary group-hover:text-text">Add profile</span>
              </button>
            </li>
          ) : null}
        </ul>

        {confirming ? (
          <div
            className="toki-step-in w-full max-w-md space-y-3 rounded-lg border border-border bg-surface p-4"
            role="alertdialog"
            aria-labelledby="remove-title"
            aria-describedby="remove-desc"
          >
            <p id="remove-title" className="text-sm font-semibold">
              Remove {confirming.name}?
            </p>
            <p id="remove-desc" className="text-[13px] text-text-secondary">
              {isLocalProfile(confirming)
                ? `${confirming.name}'s list only exists on this computer, so this deletes it for good — along with their picks and preferences. To keep a copy, export it first from Settings → Account.`
                : "Signs them out of Toki and clears their picks and preferences on this computer. Their AniList list isn't touched — they can add themselves back anytime."}
            </p>
            {error ? <InlineError>{error}</InlineError> : null}
            <div className="flex gap-2">
              <PrimaryButton onClick={() => void remove(confirming)} disabled={busy} className="h-9">
                {isLocalProfile(confirming) ? "Delete profile and list" : "Remove"}
              </PrimaryButton>
              <GhostButton ref={cancelRemoveRef} onClick={() => setConfirming(null)} disabled={busy} className="h-9">
                Cancel
              </GhostButton>
            </div>
          </div>
        ) : error ? (
          <InlineError>{error}</InlineError>
        ) : null}

        <div className="flex gap-2">
          <SecondaryButton
            ref={manageBtnRef}
            onClick={() => {
              setManaging((m) => !m);
              setConfirming(null);
            }}
            className="h-9"
          >
            {managing ? <Check className="size-4" aria-hidden /> : <Pencil className="size-4" aria-hidden />}
            {managing ? "Done" : "Manage profiles"}
          </SecondaryButton>
          {activeProfile && !managing ? (
            <GhostButton onClick={() => void navigate({ to: "/" })} className="h-9">
              Back to Toki
            </GhostButton>
          ) : null}
        </div>
      </main>
      <p className="text-xs text-text-muted">
        Each profile has its own list, picks and preferences — synced with AniList, or kept only on this computer.
      </p>
    </div>
  );
}

export function ProfileTile({
  profile,
  active,
  managing,
  disabled,
  buttonRef,
  onClick,
}: {
  profile: Profile;
  active: boolean;
  managing: boolean;
  disabled: boolean;
  buttonRef?: Ref<HTMLButtonElement>;
  onClick: () => void;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-current={active ? "true" : undefined}
      aria-label={managing ? `Remove ${profile.name}` : profile.signedOut ? `Sign in as ${profile.name}` : profile.name}
      className="group flex w-28 flex-col items-center gap-3 focus-visible:outline-transparent disabled:opacity-60"
    >
      <span
        className={cn(
          "relative block size-28 overflow-hidden rounded-lg ring-1 ring-border transition-[box-shadow,transform] duration-150 group-hover:ring-2 group-hover:ring-text group-focus-visible:outline-2 group-focus-visible:outline-offset-4 group-focus-visible:outline-text",
          active && "ring-2 ring-accent",
        )}
      >
        {profile.avatar ? (
          <Img
            src={profile.avatar}
            fade={false}
            className={cn("size-full object-cover", (profile.signedOut || managing) && "opacity-50")}
          />
        ) : (
          <span
            className={cn(
              "flex size-full items-center justify-center bg-surface-active text-3xl font-semibold uppercase text-text-secondary",
              (profile.signedOut || managing) && "opacity-50",
            )}
          >
            {profile.name.slice(0, 1)}
          </span>
        )}
        {managing ? (
          <span className="absolute inset-0 flex items-center justify-center bg-bg/40">
            <span className="flex size-10 items-center justify-center rounded-full border border-text/60 bg-bg/70">
              <X className="size-5" aria-hidden />
            </span>
          </span>
        ) : null}
      </span>
      <span className="flex w-full items-center justify-center gap-1 text-sm text-text-secondary group-hover:text-text">
        <span className="truncate">{profile.name}</span>
        {profile.pin ? <Lock className="size-3 shrink-0 text-text-muted" aria-label="PIN locked" /> : null}
      </span>
      {isLocalProfile(profile) && !managing ? (
        <span className="-mt-2 flex items-center gap-1 text-[11px] text-text-muted" title="Saved on this computer only">
          <HardDrive className="size-3" aria-hidden />
          Local
        </span>
      ) : null}
      {active && !managing ? (
        <span className="-mt-2 flex items-center gap-1 text-[11px] font-medium text-accent">
          <Check className="size-3" aria-hidden />
          Active
        </span>
      ) : null}
      {profile.signedOut && !managing ? <span className="-mt-2 text-[11px] text-warning">Sign in again</span> : null}
    </button>
  );
}

function PinPrompt({
  profile,
  purpose,
  onUnlocked,
  onCancel,
  onForgot,
}: {
  profile: Profile;
  purpose: "open" | "remove";
  onUnlocked: () => void;
  onCancel: () => void;
  /** Absent for local profiles: there's no account to prove who you are. */
  onForgot?: () => void;
}) {
  const [pin, setPin] = useState("");
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (checking) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== "Escape" || isModalOpen()) return;
      e.preventDefault();
      e.stopPropagation();
      onCancel();
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [checking, onCancel]);

  async function check(value: string) {
    setChecking(true);
    try {
      const res = await verifyProfilePin(profile.id, value);
      if (res.ok) return onUnlocked();
      setPin("");
      setError(
        res.retryInMs > 0
          ? `Too many tries. Wait ${Math.ceil(res.retryInMs / 1000)} seconds and try again.`
          : "That's not it. Try again?",
      );
    } finally {
      setChecking(false);
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col items-center justify-center gap-6 overflow-y-auto bg-bg px-6 py-10 text-text">
      <div className="toki-step-in flex flex-col items-center gap-6">
        <span className="flex items-center gap-2 text-sm text-text-muted">
          <Lock className="size-4" aria-hidden />
          Profile lock is on
        </span>
        <h1 className="text-center text-[24px] font-semibold tracking-tight">
          {purpose === "open" ? `Enter ${profile.name}'s PIN` : `Enter ${profile.name}'s PIN to remove this profile`}
        </h1>
        <PinField
          label={`${profile.name}'s PIN`}
          value={pin}
          onChange={(v) => {
            setPin(v);
            setError(null);
          }}
          onComplete={(v) => void check(v)}
          invalid={Boolean(error)}
          disabled={checking}
          autoFocus
        />
        <p className="min-h-5 text-sm text-error" role="alert">
          {error}
        </p>
        <div className="flex flex-col items-center gap-2">
          <GhostButton onClick={onCancel} className="h-9">
            Back to profiles
          </GhostButton>
          {onForgot ? (
            <button type="button" onClick={onForgot} className="text-[13px] text-text-muted hover:text-text hover:underline">
              Forgot PIN? Sign in with {profile.name}'s AniList to remove it
            </button>
          ) : (
            <p className="max-w-xs text-center text-[13px] text-text-muted">
              Local profiles have no account to recover a forgotten PIN with.
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
