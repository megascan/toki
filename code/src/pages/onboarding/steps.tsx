import {
  ArrowRight,
  CheckCircle2,
  ExternalLink,
  HardDrive,
  Loader2,
  PlayCircle,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { useEffect, useState } from "react";
import tokiMark from "@/assets/toki.svg";
import { Img } from "@/components/Img";
import { WatchPrefsFields } from "@/components/WatchPrefsFields";
import { buildAuthorizeUrl, openExternal } from "@/lib/anilist/auth";
import { useAnimeLists } from "@/lib/anilist/hooks";
import { useAuth } from "@/lib/auth-context";
import {
  getPlayerSettings,
  type PlayerProbeResult,
  playerProbe,
} from "@/lib/player/api";
import { getPrefs, setPrefs, type WatchPrefs } from "@/lib/prefs";
import { MAX_NAME_LENGTH } from "@/lib/profiles";
import {
  GhostButton,
  InlineError,
  PrimaryButton,
  SecondaryButton,
  StepFrame,
} from "./ui";

export const ANILIST_SIGNUP = "https://anilist.co/signup";

// ─── 0. Welcome ─────────────────────────────────────────────────────────────

const PITCH = [
  {
    icon: RefreshCw,
    title: "Your AniList, in sync",
    body: "Every +1, score, and status change saves to AniList instantly.",
  },
  {
    icon: PlayCircle,
    title: "Watch right here",
    body: "Pick an episode and Toki finds it for you with ani-cli.",
  },
  {
    icon: ShieldCheck,
    title: "Yours, not ours",
    body: "Open source and local-first. No Toki account, no tracking — or skip accounts and keep it all on this computer.",
  },
] as const;

export function WelcomeStep({
  stepCount,
  onNext,
}: {
  stepCount: number;
  onNext: () => void;
}) {
  return (
    <StepFrame
      eyebrow={
        <span className="flex items-center gap-2 normal-case tracking-normal">
          <img src={tokiMark} alt="" draggable={false} className="size-7" />
          <span className="text-sm font-semibold text-text">Toki</span>
        </span>
      }
      title={
        <>
          Welcome to <span className="text-accent">Toki</span>!
        </>
      }
      lead="Track it. Watch it. Pace yourself. Let's get you set up — it only takes a minute."
      footer={
        <>
          <PrimaryButton onClick={onNext} autoFocus>
            Let's go
            <ArrowRight className="size-4" aria-hidden />
          </PrimaryButton>
          <span className="text-xs text-text-muted">
            About a minute · {stepCount} quick steps
          </span>
        </>
      }
      focusHeading={false}
    >
      <ul className="space-y-3">
        {PITCH.map(({ icon: Icon, title, body }) => (
          <li
            key={title}
            className="flex gap-3 rounded-lg border border-border bg-surface p-3.5"
          >
            <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-accent/10 text-accent">
              <Icon className="size-[18px]" aria-hidden />
            </span>
            <div className="min-w-0">
              <div className="text-sm font-semibold text-text">{title}</div>
              <div className="text-[13px] text-text-secondary">{body}</div>
            </div>
          </li>
        ))}
      </ul>
    </StepFrame>
  );
}

// ─── 1. Watching preferences ────────────────────────────────────────────────

export function PrefsStep({ onNext }: { onNext: () => void }) {
  const [draft, setDraft] = useState<WatchPrefs>(getPrefs);

  return (
    <StepFrame
      eyebrow="Make it yours"
      title="What do you like to watch?"
      lead="Toki uses this for recommendations, playback and how titles show up. You can change it anytime in Settings."
      footer={
        <PrimaryButton
          onClick={() => {
            setPrefs(draft);
            onNext();
          }}
        >
          Continue
          <ArrowRight className="size-4" aria-hidden />
        </PrimaryButton>
      }
    >
      <WatchPrefsFields value={draft} onChange={setDraft} />
    </StepFrame>
  );
}

// ─── 2. AniList account ─────────────────────────────────────────────────────

export function AccountStep({
  onNext,
  onLocal,
}: {
  onNext: () => void;
  onLocal: () => void;
}) {
  const [openedSignup, setOpenedSignup] = useState(false);

  async function onCreate() {
    await openExternal(ANILIST_SIGNUP);
    setOpenedSignup(true);
  }

  return (
    <StepFrame
      eyebrow="Your list"
      title="Got an AniList account?"
      lead="With AniList, your progress follows you everywhere — phone, browser, and here. Or skip accounts and keep your list on this computer."
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <button
          type="button"
          onClick={onNext}
          className="group rounded-lg border border-border bg-surface p-4 text-left transition-colors hover:border-accent/50 hover:bg-surface-hover"
        >
          <div className="text-sm font-semibold text-text">Yep, I have one</div>
          <div className="mt-1 text-[13px] text-text-secondary">
            Let's connect it.
          </div>
          <ArrowRight
            className="mt-3 size-4 text-text-muted transition-colors group-hover:text-accent"
            aria-hidden
          />
        </button>
        <button
          type="button"
          onClick={() => void onCreate()}
          className="group rounded-lg border border-border bg-surface p-4 text-left transition-colors hover:border-accent/50 hover:bg-surface-hover"
        >
          <div className="text-sm font-semibold text-text">Not yet</div>
          <div className="mt-1 text-[13px] text-text-secondary">
            Sign up free on AniList.
          </div>
          <ExternalLink
            className="mt-3 size-4 text-text-muted transition-colors group-hover:text-accent"
            aria-hidden
          />
        </button>
      </div>

      {openedSignup ? (
        <div className="toki-step-in flex flex-wrap items-center justify-between gap-3 rounded-lg border border-accent/30 bg-accent/5 p-4">
          <p className="text-sm text-text-secondary">
            Finish signing up in your browser, then come back here.
          </p>
          <PrimaryButton onClick={onNext}>
            I'm signed up
            <ArrowRight className="size-4" aria-hidden />
          </PrimaryButton>
        </div>
      ) : null}

      <div
        className="flex items-center gap-3 text-xs text-text-muted"
        aria-hidden
      >
        <span className="h-px flex-1 bg-border" />
        or
        <span className="h-px flex-1 bg-border" />
      </div>

      <button
        type="button"
        onClick={onLocal}
        className="group flex w-full items-start gap-3 rounded-lg border border-border bg-surface p-4 text-left transition-colors hover:border-accent/50 hover:bg-surface-hover"
      >
        <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-accent/10 text-accent">
          <HardDrive className="size-[18px]" aria-hidden />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-semibold text-text">
            Keep it on this computer
          </span>
          <span className="mt-1 block text-[13px] text-text-secondary">
            No account, no sync. Your list never leaves this device. You can
            move it to AniList later.
          </span>
        </span>
        <ArrowRight
          className="mt-1 size-4 shrink-0 text-text-muted transition-colors group-hover:text-accent"
          aria-hidden
        />
      </button>
    </StepFrame>
  );
}

// ─── 2b. Local profile ──────────────────────────────────────────────────────

const LOCAL_FACTS = [
  "Your list, scores and progress are saved on this computer only.",
  "No account, no sign-in, no sync — nothing about you is sent anywhere.",
  "Show info and artwork still come from AniList's public catalogue, anonymously, like browsing without logging in.",
  "Export it anytime, or move it to an AniList account later.",
] as const;

export function LocalProfileStep({
  onCreate,
}: {
  onCreate: (name: string) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    if (!name.trim()) {
      setError("Pick a name for this profile.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onCreate(name);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't create the profile.");
      setBusy(false);
    }
  }

  return (
    <StepFrame
      eyebrow="Local profile"
      title="Keep it on this computer"
      lead="What should Toki call you? Only this computer will ever see it."
      focusHeading={false}
      footer={
        <PrimaryButton type="submit" form="local-profile-form" disabled={busy}>
          Create profile
          <ArrowRight className="size-4" aria-hidden />
        </PrimaryButton>
      }
    >
      <form
        id="local-profile-form"
        className="space-y-2"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label
          htmlFor="local-profile-name"
          className="text-sm font-medium text-text"
        >
          Profile name
        </label>
        <input
          id="local-profile-name"
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            setError(null);
          }}
          maxLength={MAX_NAME_LENGTH}
          autoComplete="off"
          spellCheck={false}
          placeholder="e.g. Sam"
          className="toki-field h-10 w-full"
        />
        {error ? <InlineError>{error}</InlineError> : null}
      </form>

      <ul className="space-y-2 rounded-lg border border-border bg-surface p-4">
        {LOCAL_FACTS.map((fact) => (
          <li
            key={fact}
            className="flex gap-2.5 text-[13px] text-text-secondary"
          >
            <ShieldCheck
              className="mt-0.5 size-3.5 shrink-0 text-accent"
              aria-hidden
            />
            {fact}
          </li>
        ))}
      </ul>
    </StepFrame>
  );
}

// ─── 3. Sign in ─────────────────────────────────────────────────────────────

export function SignInStep({
  returning,
  reauthName,
  resettingPin = false,
  addingProfile = false,
  movingName,
  autoReturn,
  error,
  onSignIn,
  onPaste,
  onCancel,
  onUseLocal,
}: {
  returning: boolean;
  /** Re-signing an existing profile whose session expired. */
  reauthName?: string;
  /** Forgot-PIN: this sign-in clears the profile's PIN. */
  resettingPin?: boolean;
  /** A new person joining from "Who's watching?". */
  addingProfile?: boolean;
  /** Moving this local profile's list to AniList. */
  movingName?: string;
  /** Offer "no account" instead (first run, adding a profile). */
  onUseLocal?: () => void;
  autoReturn: boolean;
  error: string | null;
  onSignIn: () => Promise<void>;
  onPaste: (raw: string) => Promise<void>;
  onCancel?: () => void;
}) {
  const [waiting, setWaiting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pasteDraft, setPasteDraft] = useState("");
  const [pasteError, setPasteError] = useState<string | null>(null);

  async function onClickSignIn() {
    setBusy(true);
    try {
      await onSignIn();
      setWaiting(true);
    } catch {
      // Parent surfaces the error via the `error` prop.
    } finally {
      setBusy(false);
    }
  }

  async function onSubmitPaste() {
    const raw = pasteDraft.trim();
    if (!raw) {
      setPasteError("Paste the toki:// address first.");
      return;
    }
    setPasteError(null);
    setBusy(true);
    try {
      await onPaste(raw);
    } catch (e) {
      setPasteError(
        e instanceof Error
          ? e.message
          : "That didn't work. Try copying it again?",
      );
    } finally {
      setBusy(false);
    }
  }

  const pasteForm = (
    <form
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        void onSubmitPaste();
      }}
    >
      <textarea
        value={pasteDraft}
        onChange={(e) => setPasteDraft(e.target.value)}
        rows={3}
        spellCheck={false}
        placeholder="toki://auth/callback#access_token=…"
        aria-label="Address from your browser"
        className="toki-field resize-none py-2 font-mono text-xs"
      />
      {pasteError ? <InlineError>{pasteError}</InlineError> : null}
      <SecondaryButton type="submit" disabled={busy} className="h-9">
        Use this
      </SecondaryButton>
    </form>
  );

  return (
    <StepFrame
      eyebrow={
        returning
          ? null
          : movingName
            ? "Move to AniList"
            : addingProfile
              ? "New profile"
              : "Almost there"
      }
      title={
        movingName
          ? `Move ${movingName} to AniList`
          : resettingPin && reauthName
            ? `Forgot ${reauthName}'s PIN?`
            : reauthName
              ? `Welcome back, ${reauthName}!`
              : returning
                ? "Welcome back!"
                : "Sign in with AniList"
      }
      lead={
        movingName
          ? "Sign in with the AniList account that should get this list. Next, you'll choose how to upload it — nothing on this computer is deleted until it's done."
          : resettingPin
            ? `Sign in with ${reauthName}'s AniList account and Toki removes the PIN. You can set a new one in Settings.`
            : reauthName
              ? "Your AniList sign-in expired. Sign in again to pick up right where you left off."
              : returning
                ? "Sign in to pick up right where you left off."
                : "AniList will ask if Toki can update your list. Hit Approve and you're done."
      }
      footer={
        onCancel || onUseLocal ? (
          <>
            {onCancel ? (
              <GhostButton onClick={onCancel}>
                {movingName ? "Cancel" : "Back to profiles"}
              </GhostButton>
            ) : null}
            {onUseLocal ? (
              <GhostButton onClick={onUseLocal} className="gap-2">
                <HardDrive className="size-4" aria-hidden />
                Use Toki without an account
              </GhostButton>
            ) : null}
          </>
        ) : undefined
      }
    >
      {addingProfile || reauthName || movingName ? <OtherPersonHint /> : null}

      <div className="space-y-3">
        <PrimaryButton
          onClick={() => void onClickSignIn()}
          disabled={busy}
          className="h-11 w-full text-[15px]"
          autoFocus={returning}
        >
          {waiting ? "Open AniList again" : "Sign in with AniList"}
          <ExternalLink className="size-4" aria-hidden />
        </PrimaryButton>

        {waiting && autoReturn ? (
          <div
            className="toki-step-in flex items-center gap-3 rounded-lg border border-border bg-surface p-3.5"
            role="status"
          >
            <Loader2
              className="size-4 shrink-0 animate-spin text-accent"
              aria-hidden
            />
            <p className="text-sm text-text-secondary">
              Waiting for AniList… approve Toki in your browser and you'll land
              right back here.
            </p>
          </div>
        ) : null}
      </div>

      {error ? <InlineError>{error}</InlineError> : null}

      {autoReturn ? (
        <details className="group rounded-lg border border-border bg-surface open:pb-4">
          <summary className="cursor-pointer list-none px-4 py-3 text-sm font-medium text-text-secondary transition-colors hover:text-text">
            <span className="mr-2 inline-block transition-transform group-open:rotate-90">
              ›
            </span>
            Didn't come back to Toki?
          </summary>
          <div className="space-y-3 px-4">
            <p className="text-[13px] text-text-secondary">
              If your browser got stuck on a{" "}
              <code className="text-text">toki://</code> page, copy the whole
              address bar and paste it here.
            </p>
            {pasteForm}
          </div>
        </details>
      ) : (
        <div className="space-y-2 rounded-lg border border-border bg-surface p-4">
          <p className="text-sm text-text-secondary">
            After you approve, your browser tries to open a{" "}
            <code className="text-text">toki://</code> link. Copy that whole
            address and paste it here.
          </p>
          {pasteForm}
        </div>
      )}
    </StepFrame>
  );
}

/** Toki can't pick the AniList account — the browser's logged-in session does. */
function OtherPersonHint() {
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-2 rounded-lg border border-border bg-surface p-3.5">
      <p className="text-[13px] text-text-secondary">
        AniList signs in whoever is logged in on anilist.co in your browser. If
        that's someone else, log out there first — or open the sign-in link in a
        private window.
      </p>
      <button
        type="button"
        onClick={() =>
          void navigator.clipboard
            .writeText(buildAuthorizeUrl())
            .then(() => setCopied(true))
            .catch(() => undefined)
        }
        className="text-[13px] font-medium text-accent hover:underline"
      >
        {copied
          ? "Copied — paste it into a private window"
          : "Copy sign-in link"}
      </button>
    </div>
  );
}

// ─── 4. You're in ───────────────────────────────────────────────────────────

function countEntries(
  lists: { entries: { id: number }[] }[] | undefined,
): number | null {
  if (!lists) return null;
  const ids = new Set<number>();
  for (const g of lists) for (const e of g.entries) ids.add(e.id);
  return ids.size;
}

export function DoneStep({
  isDesktop,
  onFinish,
}: {
  isDesktop: boolean;
  onFinish: () => void;
}) {
  const { viewer, isLocal } = useAuth();
  const lists = useAnimeLists();
  const total = countEntries(lists.data?.collection.lists);
  const [probe, setProbe] = useState<PlayerProbeResult | null>(null);

  useEffect(() => {
    if (!isDesktop) return;
    let cancelled = false;
    void (async () => {
      const { aniCliPath } = await getPlayerSettings();
      const result = await playerProbe(aniCliPath);
      if (!cancelled) setProbe(result);
    })();
    return () => {
      cancelled = true;
    };
  }, [isDesktop]);

  const avatar = viewer?.avatar.large ?? viewer?.avatar.medium;
  const missing = probe
    ? [
        !probe.aniCli.found && "ani-cli",
        !probe.fzf.found && "fzf",
        !probe.mpv.found && "mpv",
      ].filter((x): x is string => Boolean(x))
    : [];

  return (
    <StepFrame
      eyebrow={
        <span className="flex items-center gap-1.5 text-success">
          <CheckCircle2 className="size-3.5" aria-hidden />
          {isLocal ? "Saved on this computer" : "Connected"}
        </span>
      }
      title={viewer ? `You're in, ${viewer.name}!` : "You're in!"}
      lead={
        isLocal
          ? total
            ? `Your list has ${total} anime, and it stays on this computer.`
            : "Your list lives on this computer. Search for something to start tracking — or bring a list in from Settings → Account."
          : total == null
            ? "Syncing your list…"
            : total === 0
              ? "Your list is empty for now — search for something to start tracking."
              : `We found ${total} anime on your list. Nice.`
      }
      footer={
        <PrimaryButton onClick={onFinish} autoFocus>
          Take me to my library
          <ArrowRight className="size-4" aria-hidden />
        </PrimaryButton>
      }
    >
      {avatar ? (
        <Img
          src={avatar}
          fade={false}
          className="toki-step-in size-16 rounded-lg object-cover ring-1 ring-border"
        />
      ) : null}

      {isDesktop ? (
        <div className="rounded-lg border border-border bg-surface p-4">
          <div className="flex items-center gap-2 text-sm font-semibold text-text">
            <PlayCircle className="size-4 text-accent" aria-hidden />
            Watching in Toki
            <span className="text-xs font-normal text-text-muted">
              (optional)
            </span>
          </div>
          {!probe ? (
            <p
              className="mt-1.5 flex items-center gap-2 text-[13px] text-text-muted"
              role="status"
            >
              <Loader2 className="size-3.5 animate-spin" aria-hidden />
              Checking your player setup…
            </p>
          ) : probe.ready ? (
            <p className="mt-1.5 text-[13px] text-success">
              All set — ani-cli is ready, so you can hit Play on any episode.
            </p>
          ) : (
            <p className="mt-1.5 text-[13px] text-text-secondary">
              To play episodes, install{" "}
              {missing.map((m, i) => (
                <span key={m}>
                  {i > 0 ? (i === missing.length - 1 ? " and " : ", ") : null}
                  <code className="text-text">{m}</code>
                </span>
              ))}{" "}
              with your package manager. Tracking works fine without it — you
              can check again anytime in Settings.
            </p>
          )}
        </div>
      ) : null}
    </StepFrame>
  );
}
