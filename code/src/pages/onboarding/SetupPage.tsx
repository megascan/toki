/**
 * Setup catch-up: opens on launch when a release added setup steps this user
 * hasn't done (lib/setup.ts), and from Settings → "Run setup again" (replay
 * runs every step). Same look as onboarding, only the steps that matter.
 */

import { Navigate, useNavigate, useSearch } from "@tanstack/react-router";
import { ArrowRight, CheckCircle2, Clock, Wand2 } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { useAuth } from "@/lib/auth-context";
import {
  missingSteps,
  SETUP_STEPS,
  type SetupStepMeta,
  setupPromptShown,
  snoozeSetup,
} from "@/lib/setup";
import { OnboardingLayout } from "./layout";
import { SetupStepView } from "./setupSteps";
import { GhostButton, PrimaryButton, StepFrame } from "./ui";

export type SetupSearch = { all?: boolean; from?: string };

export function parseSetupSearch(search: Record<string, unknown>): SetupSearch {
  return {
    all:
      search.all === true || search.all === "1" || search.all === 1
        ? true
        : undefined,
    // Only in-app paths (never somewhere arbitrary), and never back into setup itself.
    from:
      typeof search.from === "string" &&
      search.from.startsWith("/") &&
      !search.from.startsWith("//") &&
      !search.from.startsWith("/setup")
        ? search.from
        : undefined,
  };
}

type Phase = "intro" | number | "done";

export function SetupPage() {
  const { all, from } = useSearch({ from: "/setup" });
  const navigate = useNavigate();
  const { viewer } = useAuth();
  // Fixed for this visit, so finishing a step doesn't shift the list mid-flow.
  const [steps] = useState<SetupStepMeta[]>(() =>
    all ? SETUP_STEPS : missingSteps(),
  );
  const [phase, setPhase] = useState<Phase>("intro");
  // Shown now — don't auto-redirect here again this session.
  useEffect(() => setupPromptShown(), []);

  const leave = () => void navigate({ to: from ?? "/", replace: true });

  // Nothing to do (e.g. finished in another window) — straight back.
  if (!steps.length) return <Navigate to={from ?? "/"} replace />;

  const index = typeof phase === "number" ? phase : -1;
  const progress =
    index >= 0
      ? {
          current: index + 1,
          total: steps.length,
          onBack: () => setPhase(index === 0 ? "intro" : index - 1),
        }
      : null;

  let content: ReactNode;
  if (phase === "intro") {
    content = (
      <StepFrame
        eyebrow={all ? "Setup" : "What's new"}
        title={
          all
            ? "Run setup again"
            : `Welcome back${viewer ? `, ${viewer.name}` : ""}!`
        }
        lead={
          all
            ? "Go through Toki's setup steps again — your current choices are kept until you change them."
            : `Toki learned ${steps.length === 1 ? "a new trick" : "a few new tricks"} since you set it up. ${
                steps.length === 1 ? "It takes" : "They take"
              } a few seconds.`
        }
        footer={
          <>
            <PrimaryButton onClick={() => setPhase(0)} autoFocus>
              {all ? "Start" : "Let's set it up"}
              <ArrowRight className="size-4" aria-hidden />
            </PrimaryButton>
            <GhostButton
              onClick={() => {
                if (!all) snoozeSetup();
                leave();
              }}
            >
              {all ? "Cancel" : "Not now"}
            </GhostButton>
          </>
        }
        focusHeading={false}
      >
        <ul className="space-y-2">
          {steps.map((s) => (
            <li
              key={s.id}
              className="flex gap-3 rounded-lg border border-border bg-surface p-3.5"
            >
              <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-accent/10 text-accent">
                <Wand2 className="size-3.5" aria-hidden />
              </span>
              <div className="min-w-0">
                <div className="text-sm font-semibold text-text">{s.title}</div>
                <div className="text-[13px] text-text-secondary">{s.blurb}</div>
              </div>
            </li>
          ))}
        </ul>
        {!all ? (
          <p className="flex items-center gap-1.5 text-xs text-text-muted">
            <Clock className="size-3.5" aria-hidden />
            "Not now" asks again in a week. You can also finish from Home or
            Settings.
          </p>
        ) : null}
      </StepFrame>
    );
  } else if (phase === "done") {
    content = (
      <StepFrame
        eyebrow={
          <span className="flex items-center gap-1.5 text-success">
            <CheckCircle2 className="size-3.5" aria-hidden />
            Done
          </span>
        }
        title="You're all set"
        lead="Change any of this later in Settings."
        footer={
          <PrimaryButton onClick={leave} autoFocus>
            Back to Toki
            <ArrowRight className="size-4" aria-hidden />
          </PrimaryButton>
        }
      />
    );
  } else {
    content = (
      <SetupStepView
        id={steps[phase].id}
        onNext={() => setPhase(phase + 1 < steps.length ? phase + 1 : "done")}
      />
    );
  }

  return (
    <OnboardingLayout stepKey={String(phase)} progress={progress}>
      {content}
    </OnboardingLayout>
  );
}
