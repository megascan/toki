/**
 * Component for each registered setup step (lib/setup.ts). Rendered by both
 * first-run onboarding and the catch-up flow; finishing a step records it as
 * done so it's never asked again.
 */
import type { ComponentType } from "react";
import { markStepsDone, type SetupStepId } from "@/lib/setup";
import { PrefsStep } from "./steps";
import { TasteModelStep } from "./tasteModelStep";

const SETUP_STEP_COMPONENTS: Record<
  SetupStepId,
  ComponentType<{ onNext: () => void }>
> = {
  prefs: PrefsStep,
  "taste-model": TasteModelStep,
};

export function SetupStepView({
  id,
  onNext,
}: {
  id: SetupStepId;
  onNext: () => void;
}) {
  const Step = SETUP_STEP_COMPONENTS[id];
  return (
    <Step
      onNext={() => {
        markStepsDone([id]);
        onNext();
      }}
    />
  );
}
