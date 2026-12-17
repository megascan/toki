import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { MoveToAniListPanel } from "@/components/ListTransfer";
import { beginOAuthLogin } from "@/lib/anilist/auth";
import { useAuth } from "@/lib/auth-context";
import { setProfilePin } from "@/lib/profiles";
import { missingSteps, SETUP_STEPS, type SetupStepId } from "@/lib/setup";
import { OnboardingLayout } from "./layout";
import { SetupStepView } from "./setupSteps";
import {
  AccountStep,
  DoneStep,
  LocalProfileStep,
  SignInStep,
  WelcomeStep,
} from "./steps";
import { StepFrame } from "./ui";

/** "local" stands in for "signin" when someone picks a no-account profile. */
type StepId =
  "welcome" | SetupStepId | "account" | "signin" | "local" | "upload" | "done";

/**
 * Run order. Registered setup steps (lib/setup.ts) slot in after Welcome, so
 * a feature's step appears here automatically when it's added.
 */
const FIRST_RUN: StepId[] = [
  "welcome",
  ...SETUP_STEPS.map((s) => s.id),
  "account",
  "signin",
  "done",
];

/**
 * Adding a profile: sign in first, so the setup steps that follow save to the
 * new person (they're filled in once we know who that is).
 */
const ADD_PROFILE: StepId[] = ["account", "signin", "done"];

/** Moving a local profile to AniList: sign in, upload, done. */
const UPGRADE: StepId[] = ["signin", "upload", "done"];

/** Numbered steps (welcome and done sit outside the progress bar). */
const numbered = (order: StepId[]): StepId[] =>
  order.filter((s) => s !== "welcome" && s !== "done");

const isSetupStep = (s: StepId): s is SetupStepId =>
  SETUP_STEPS.some((x) => x.id === s);

/** UI hint only (not a secret): finished onboarding before → "Welcome back" sign-in. */
const ONBOARDED_KEY = "toki:onboarded";

function hasOnboarded(): boolean {
  try {
    return localStorage.getItem(ONBOARDED_KEY) === "1";
  } catch {
    return false;
  }
}

function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/** Desktop builds register toki:// so AniList can hand the token straight back. */
function useDeepLinkReady(): { inDesktop: boolean; schemeReady: boolean } {
  const [inDesktop] = useState(isTauri);
  const [schemeReady, setSchemeReady] = useState(false);

  useEffect(() => {
    if (!inDesktop) return;
    let cancelled = false;
    void (async () => {
      try {
        const { register, isRegistered } = await import(
          "@tauri-apps/plugin-deep-link"
        );
        // Belt-and-suspenders with Rust register_all — ensures toki:// points at this build.
        await register("toki");
        const ok = await isRegistered("toki");
        if (!cancelled) setSchemeReady(ok ?? true);
      } catch {
        if (!cancelled) setSchemeReady(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [inDesktop]);

  return { inDesktop, schemeReady };
}

export type OnboardingMode =
  | { kind: "first-run" }
  /** Another person joins from "Who's watching?". */
  | { kind: "add-profile"; onCancel: () => void }
  /** A profile whose sign-in expired, or whose PIN was forgotten (signing in again clears it). */
  | {
      kind: "reauth";
      id: number;
      name: string;
      resetPin: boolean;
      onCancel: () => void;
    }
  /** A local profile's list moves to an AniList account. */
  | { kind: "upgrade"; fromId: number; name: string; onCancel: () => void };

export function OnboardingPage({
  onFinish,
  mode = { kind: "first-run" },
}: {
  onFinish: () => void;
  mode?: OnboardingMode;
}) {
  const {
    token,
    viewer,
    profiles,
    signInError: authError,
    ingestOAuthCallback,
    createLocalProfile,
  } = useAuth();
  const firstRun = mode.kind === "first-run";
  const [returning] = useState(
    () => mode.kind === "reauth" || (firstRun && hasOnboarded()),
  );
  const [order, setOrder] = useState<StepId[]>(
    firstRun ? FIRST_RUN : mode.kind === "upgrade" ? UPGRADE : ADD_PROFILE,
  );
  const [step, setStep] = useState<StepId>(() =>
    returning ? "signin" : order[0],
  );
  const [signInError, setSignInError] = useState<string | null>(null);
  const { inDesktop, schemeReady } = useDeepLinkReady();
  const autoReturn = inDesktop && schemeReady;

  // Only a sign-in that happens on this screen counts (someone may already be active).
  const startToken = useRef(token);
  // People who already have a working profile here. If AniList hands one of
  // them back, the browser is still logged in as that person.
  const [known] = useState(
    () =>
      new Map(
        profiles
          .filter((p) => !p.signedOut)
          .map((p) => [p.id, p.name] as const),
      ),
  );

  /** Someone is now active (signed in, or a local profile was made): finish their setup. */
  const afterIdentity = useCallback(
    (gate: "signin" | "local") => {
      if (firstRun) {
        setStep("done");
        return;
      }
      // Now we know who it is: run the setup steps this person hasn't done.
      const pending = missingSteps().map((s) => s.id);
      const nextOrder: StepId[] = [
        ...order.slice(0, order.indexOf(gate) + 1),
        ...pending,
        "done",
      ];
      setOrder(nextOrder);
      setStep(nextOrder[nextOrder.indexOf(gate) + 1]);
    },
    [firstRun, order],
  );

  // Token arrives via deep link (DeepLinkBridge) or paste; advance once AniList knows who you are.
  useEffect(() => {
    if (step !== "signin" || !token || !viewer || token === startToken.current)
      return;
    if (mode.kind === "add-profile" && known.has(viewer.id)) {
      startToken.current = token;
      setSignInError(
        `AniList signed in ${known.get(viewer.id)}, who already has a profile. Log out on anilist.co in your browser (or open the sign-in link in a private window) and sign in as the new person.`,
      );
      return;
    }
    if (mode.kind === "upgrade") {
      setStep("upload");
      return;
    }
    // Proved it's them on AniList — that's enough to drop a forgotten PIN.
    if (mode.kind === "reauth" && mode.resetPin && viewer.id === mode.id)
      void setProfilePin(mode.id, null);
    afterIdentity("signin");
  }, [step, token, viewer, mode, known, afterIdentity]);

  /** Swap the sign-in step for the local-profile step (or back), then go there. */
  function chooseGate(gate: "signin" | "local") {
    const other = gate === "local" ? "signin" : "local";
    const nextOrder = order.map((s) => (s === other ? gate : s));
    setOrder(nextOrder);
    setStep(gate);
  }

  async function onCreateLocal(name: string) {
    await createLocalProfile(name);
    afterIdentity("local");
  }

  useEffect(() => {
    if (step !== "done") return;
    try {
      localStorage.setItem(ONBOARDED_KEY, "1");
    } catch {
      // Non-essential.
    }
  }, [step]);

  const staleAuthError = useRef(authError);
  useEffect(() => {
    if (step === "signin" && authError && authError !== staleAuthError.current)
      setSignInError(authError);
  }, [step, authError]);

  async function onSignIn() {
    setSignInError(null);
    try {
      await beginOAuthLogin();
    } catch (e) {
      setSignInError(
        e instanceof Error ? e.message : "Couldn't open your browser.",
      );
      throw e;
    }
  }

  async function onPaste(raw: string) {
    setSignInError(null);
    const ok = await ingestOAuthCallback(raw);
    if (!ok)
      throw new Error(
        "That doesn't look like an AniList sign-in link. Try copying it again?",
      );
  }

  const steps = numbered(order);
  const numberedIndex = steps.indexOf(step);
  const gate = order.includes("local") ? "local" : "signin";
  const signedIn = order.indexOf(step) > order.indexOf(gate);
  // No going back past sign-in (it's done); before it, the first step backs out of the flow.
  const back = signedIn
    ? undefined
    : numberedIndex > 0 || firstRun
      ? (() => {
          const prev = order[order.indexOf(step) - 1];
          return prev ? () => setStep(prev) : undefined;
        })()
      : "onCancel" in mode
        ? mode.onCancel
        : undefined;
  const next = () => setStep(order[order.indexOf(step) + 1]);

  let content: ReactNode;
  if (isSetupStep(step)) {
    content = <SetupStepView id={step} onNext={next} />;
  } else
    switch (step) {
      case "welcome":
        content = <WelcomeStep stepCount={steps.length} onNext={next} />;
        break;
      case "account":
        content = (
          <AccountStep
            onNext={() => chooseGate("signin")}
            onLocal={() => chooseGate("local")}
          />
        );
        break;
      case "local":
        content = <LocalProfileStep onCreate={onCreateLocal} />;
        break;
      case "upload":
        content =
          mode.kind === "upgrade" ? (
            <StepFrame
              eyebrow="Move to AniList"
              title={`Upload ${mode.name}'s list`}
              lead="Choose how it should land on your AniList list."
            >
              <MoveToAniListPanel fromId={mode.fromId} onDone={next} />
            </StepFrame>
          ) : null;
        break;
      case "signin":
        content = (
          <SignInStep
            returning={returning}
            reauthName={mode.kind === "reauth" ? mode.name : undefined}
            resettingPin={mode.kind === "reauth" && mode.resetPin}
            addingProfile={mode.kind === "add-profile"}
            movingName={mode.kind === "upgrade" ? mode.name : undefined}
            onUseLocal={
              mode.kind === "first-run" || mode.kind === "add-profile"
                ? () => chooseGate("local")
                : undefined
            }
            onCancel={
              mode.kind === "reauth" || mode.kind === "upgrade"
                ? mode.onCancel
                : undefined
            }
            autoReturn={autoReturn}
            error={signInError}
            onSignIn={onSignIn}
            onPaste={onPaste}
          />
        );
        break;
      case "done":
        content = <DoneStep isDesktop={inDesktop} onFinish={onFinish} />;
        break;
    }

  return (
    <OnboardingLayout
      stepKey={step}
      progress={
        numberedIndex >= 0 && !(returning && step === "signin")
          ? { current: numberedIndex + 1, total: steps.length, onBack: back }
          : null
      }
    >
      {content}
    </OnboardingLayout>
  );
}
