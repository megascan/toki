/**
 * Server mode, phone side (lib/remote.ts): before the app mounts, swap this
 * browser's profile registry for the profile the pairing link belongs to and
 * hold its token in memory — AuthProvider then signs straight in. Without a
 * working pairing, lists the computer's profiles to sign in as (or takes a
 * pairing link). Passes through on desktop.
 */
import { useEffect, useId, useState, type ReactNode } from "react";
import { ExternalLink } from "lucide-react";
import {
  ANILIST_PIN_CLIENT_ID,
  buildAuthorizeUrl,
  parseOAuthCallback,
  setStoredToken,
} from "@/lib/anilist/auth";
import {
  PROFILE_LS_KEYS,
  deleteProfile,
  getProfiles,
  scopedKey,
  upsertProfile,
} from "@/lib/profiles";
import {
  RemoteUnpairedError,
  captureRemoteKey,
  claimHostProfile,
  fetchHostProfiles,
  fetchRemoteSession,
  inRemote,
  keyFromPairingInput,
  setRemoteKey,
  type HostProfile,
  type RemoteSession,
} from "@/lib/remote";
import { OnboardingLayout } from "@/pages/onboarding/layout";
import { GhostButton, InlineError, PrimaryButton, SecondaryButton, StepFrame } from "@/pages/onboarding/ui";
import { ProfileTile } from "@/pages/ProfilesPage";

type GateState =
  | { kind: "loading" }
  | { kind: "ready" }
  | { kind: "unpaired"; message?: string }
  | { kind: "error"; message: string };

async function adopt(s: RemoteSession) {
  const { id } = s.profile;
  // This browser is one person: whoever the link was made for.
  for (const p of getProfiles()) if (p.id !== id) deleteProfile(p.id);
  upsertProfile(s.profile);
  await setStoredToken(id, s.token);
  for (const key of PROFILE_LS_KEYS) {
    const v = s.seed[key];
    if (v != null && localStorage.getItem(scopedKey(key, id)) == null) localStorage.setItem(scopedKey(key, id), v);
  }
  localStorage.setItem("toki:onboarded", "1");
}

export function RemoteGate({ children }: { children: ReactNode }) {
  const [remote] = useState(inRemote);
  const [state, setState] = useState<GateState>(() => (remote ? { kind: "loading" } : { kind: "ready" }));
  const [attempt, setAttempt] = useState(0);
  // Launched from the home screen with the key this device was unpaired from.
  const [declined, setDeclined] = useState(false);

  useEffect(() => {
    if (!remote) return;
    let cancelled = false;
    if (captureRemoteKey()) setDeclined(true);
    void fetchRemoteSession()
      .then(adopt)
      .then(() => !cancelled && setState({ kind: "ready" }))
      .catch((e: unknown) => {
        if (cancelled) return;
        if (e instanceof RemoteUnpairedError) {
          setState({ kind: "unpaired", message: attempt > 0 ? "That link didn't work — make a fresh one on your computer." : undefined });
        } else {
          setState({ kind: "error", message: e instanceof Error ? e.message : String(e) });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [remote, attempt]);

  if (state.kind === "ready") return children;
  if (state.kind === "loading") {
    return <div className="flex h-full items-center justify-center text-sm text-text-muted">Connecting to Toki…</div>;
  }
  const retry = () => {
    setState({ kind: "loading" });
    setAttempt((n) => n + 1);
  };
  return (
    <PairScreen
      state={state}
      onRetry={retry}
      unpaired={declined}
    />
  );
}

function PairScreen({
  state,
  onRetry,
  unpaired,
}: {
  state: Extract<GateState, { kind: "unpaired" | "error" }>;
  onRetry: () => void;
  /** This device was unpaired on purpose; say so rather than look broken. */
  unpaired: boolean;
}) {
  const [link, setLink] = useState("");
  const key = keyFromPairingInput(link);
  const [profiles, setProfiles] = useState<HostProfile[] | null>(null);
  const [signingIn, setSigningIn] = useState<HostProfile | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const linkInputId = useId();
  const linkErrorId = useId();

  useEffect(() => {
    if (state.kind !== "unpaired") return;
    let cancelled = false;
    void fetchHostProfiles()
      .then((list) => !cancelled && setProfiles(list))
      .catch(() => !cancelled && setProfiles([]));
    return () => {
      cancelled = true;
    };
  }, [state.kind]);

  if (state.kind === "error") {
    return (
      <OnboardingLayout stepKey="remote-error" footer="Toki runs on your computer; this is a window into it.">
        <StepFrame
          title="Can't reach Toki"
          lead="Your phone found the page, but Toki on your computer didn't answer."
          footer={<PrimaryButton onClick={onRetry}>Try again</PrimaryButton>}
        >
          <InlineError>{state.message}</InlineError>
        </StepFrame>
      </OnboardingLayout>
    );
  }

  if (signingIn) {
    return (
      <OnboardingLayout stepKey="remote-sign-in" footer="Toki runs on your computer; this is a window into it.">
        <ClaimStep
          profile={signingIn}
          onPaired={(k) => {
            setRemoteKey(k);
            onRetry();
          }}
          onBack={() => setSigningIn(null)}
        />
      </OnboardingLayout>
    );
  }

  const pickable = profiles?.length ? profiles : null;

  const unpairedNote = unpaired ? (
    <p className="rounded-lg border border-border bg-surface p-3.5 text-sm text-text-secondary">
      You unpaired this device. To use it again, sign in{pickable ? " below" : ""} or pair with a link from your
      computer.
    </p>
  ) : null;

  // The main action when there's no profile to pick; a fallback under the picker.
  const linkForm = (primary: boolean) => (
    <form
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (!key) return;
        setRemoteKey(key);
        onRetry();
      }}
    >
      <label htmlFor={linkInputId} className="block text-sm font-medium text-text">
        Pairing link
      </label>
      <div className="flex flex-col gap-3 sm:flex-row">
        <input
          id={linkInputId}
          value={link}
          onChange={(e) => setLink(e.target.value)}
          placeholder="http://192.168.…/?key=…"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          aria-invalid={Boolean(state.message)}
          aria-describedby={state.message ? linkErrorId : undefined}
          className="toki-field h-10 min-w-0 flex-1 font-mono text-xs"
        />
        {primary ? (
          <PrimaryButton type="submit" disabled={!key}>
            Pair
          </PrimaryButton>
        ) : (
          <SecondaryButton type="submit" disabled={!key}>
            Pair
          </SecondaryButton>
        )}
      </div>
    </form>
  );

  const qrHint = (
    <>
      On your computer, open Toki → <span className="text-text">Settings → Devices</span> and scan the QR code with
      this phone's camera. Or paste the link shown there:
    </>
  );

  if (!pickable) {
    return (
      <OnboardingLayout stepKey="remote-pair" footer="Toki runs on your computer; this is a window into it.">
        <StepFrame eyebrow="Toki on this device" title="Pair with your computer" lead={qrHint}>
          {unpairedNote}
          {state.message ? <InlineError id={linkErrorId}>{state.message}</InlineError> : null}
          {linkForm(true)}
        </StepFrame>
      </OnboardingLayout>
    );
  }

  return (
    <OnboardingLayout stepKey="remote-profiles" footer="Toki runs on your computer; this is a window into it.">
      <StepFrame
        eyebrow="Toki on this device"
        title="Who's watching?"
        lead="Pick your profile, then sign in with its AniList account."
      >
        {unpairedNote}
        {state.message ? <InlineError id={linkErrorId}>{state.message}</InlineError> : null}
        <ul className="flex flex-wrap gap-5">
          {pickable.map((p) => (
            <li key={p.id}>
              <ProfileTile
                profile={{ ...p, kind: p.local ? "local" : "anilist", addedAt: 0 }}
                active={false}
                managing={false}
                disabled={false}
                onClick={() => {
                  if (p.local) setNotice(`${p.name} is a local profile — its list stays on the computer, so it can't open here.`);
                  else setSigningIn(p);
                }}
              />
            </li>
          ))}
        </ul>
        {notice ? <InlineError>{notice}</InlineError> : null}
        <details className="group rounded-lg border border-border bg-surface open:pb-4">
          <summary className="cursor-pointer list-none px-4 py-3 text-sm font-medium text-text-secondary transition-colors hover:text-text">
            <span className="mr-2 inline-block transition-transform group-open:rotate-90">›</span>
            Have a pairing link instead?
          </summary>
          <div className="space-y-3 px-4">
            <p className="text-[13px] text-text-secondary">{qrHint}</p>
            {linkForm(false)}
          </div>
        </details>
      </StepFrame>
    </OnboardingLayout>
  );
}

/** Sign in on this device as the picked profile; the computer checks with AniList that it's really them. */
function ClaimStep({
  profile,
  onPaired,
  onBack,
}: {
  profile: HostProfile;
  onPaired: (key: string) => void;
  onBack: () => void;
}) {
  const [opened, setOpened] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const claimInputId = useId();
  const claimErrorId = useId();
  const back = <GhostButton onClick={onBack}>Back to profiles</GhostButton>;

  if (!ANILIST_PIN_CLIENT_ID) {
    return (
      <StepFrame
        title={`Sign in as ${profile.name}`}
        lead="This build of Toki can't sign in from another device yet. Pair with the QR code in Settings → Devices on your computer instead."
        footer={back}
      />
    );
  }

  async function submit() {
    const token = parseOAuthCallback(draft);
    if (!token) {
      setError("Paste the code AniList showed you.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      onPaired(await claimHostProfile(profile.id, token));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <StepFrame
      title={`Sign in as ${profile.name}`}
      lead={`Approve Toki on AniList as ${profile.name}. AniList then shows a long code — copy it and paste it here.`}
      footer={back}
    >
      <PrimaryButton
        onClick={() => {
          window.open(buildAuthorizeUrl(ANILIST_PIN_CLIENT_ID!), "_blank", "noopener,noreferrer");
          setOpened(true);
        }}
        className="h-11 w-full text-[15px]"
      >
        {opened ? "Open AniList again" : "Sign in with AniList"}
        <ExternalLink className="size-4" aria-hidden />
      </PrimaryButton>
      <p className="text-[13px] text-text-secondary">
        AniList signs in whoever is logged in on anilist.co in this browser. If that's someone else, log out there
        first.
      </p>
      <form
        className="space-y-2"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label htmlFor={claimInputId} className="block text-sm font-medium text-text">
          Code from AniList
        </label>
        <textarea
          id={claimInputId}
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            setError(null);
          }}
          rows={3}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          placeholder="Paste the code from AniList"
          aria-invalid={Boolean(error)}
          aria-describedby={error ? claimErrorId : undefined}
          className="toki-field resize-none py-2 font-mono text-xs"
        />
        {error ? <InlineError id={claimErrorId}>{error}</InlineError> : null}
        <SecondaryButton type="submit" disabled={busy || !draft.trim()} className="h-9">
          {busy ? "Checking…" : "Sign in"}
        </SecondaryButton>
      </form>
    </StepFrame>
  );
}
