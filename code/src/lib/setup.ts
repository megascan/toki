/**
 * Versioned setup. Every onboarding step that configures a feature is
 * registered here; Toki remembers which ones the user has completed. When a
 * release adds a step, existing users get a short catch-up flow with just the
 * missing steps (pages/onboarding/SetupPage.tsx) — new users get every step in
 * normal onboarding. Adding a step = add it here + its component in
 * pages/onboarding/setupSteps.tsx.
 *
 * Pure logic over an injectable storage so it's testable outside the browser.
 * The default storage is the active profile's (lib/profiles), so each person
 * gets their own setup.
 */
import { onActiveProfileChange, profileStorage } from "@/lib/profiles";
import { inTauri } from "@/lib/secrets";

export type SetupStepId = "prefs" | "taste-model";

export type SetupStepMeta = {
  id: SetupStepId;
  /** Shown in the catch-up intro list. */
  title: string;
  /** One line on what the step unlocks — "what's new" copy. */
  blurb: string;
  /** Pre-existing data that already counts as done (e.g. set in Settings first). */
  alreadyDone?: (storage: KV) => boolean;
};

/** Order = the order steps run in, in both onboarding and catch-up. */
export const SETUP_STEPS: SetupStepMeta[] = [
  {
    id: "prefs",
    title: "What you like to watch",
    blurb: "Series or movies, sub or dub, and English or Japanese titles.",
    alreadyDone: (s) => s.getItem("toki:prefs") != null,
  },
  {
    id: "taste-model",
    title: "Smarter picks",
    blurb:
      "An optional on-device model that reads synopses, so For you finds shows like the ones you love.",
    // Desktop only — the browser preview has no model to download.
    alreadyDone: () => !inTauri(),
  },
];

/** Snoozing hides the prompt this long — unless a step appears that wasn't snoozed. */
export const SNOOZE_MS = 7 * 24 * 60 * 60 * 1000;

export type KV = Pick<Storage, "getItem" | "setItem">;

type SetupState = {
  completed: SetupStepId[];
  /** Missing steps at the time the user said "Not now", and until when. */
  snoozed?: { ids: SetupStepId[]; until: number };
};

const KEY = "toki:setup";

function load(storage: KV): SetupState {
  try {
    const raw = JSON.parse(storage.getItem(KEY) ?? "null") as SetupState | null;
    return { completed: raw?.completed ?? [], snoozed: raw?.snoozed };
  } catch {
    return { completed: [] };
  }
}

function save(storage: KV, state: SetupState) {
  try {
    storage.setItem(KEY, JSON.stringify(state));
  } catch {
    // Non-essential; worst case the prompt shows again.
  }
}

function defaultStorage(): KV {
  return profileStorage();
}

export function isStepDone(
  id: SetupStepId,
  storage: KV = defaultStorage(),
): boolean {
  if (load(storage).completed.includes(id)) return true;
  return SETUP_STEPS.find((s) => s.id === id)?.alreadyDone?.(storage) ?? false;
}

/** Registered steps this user hasn't completed, in run order. */
export function missingSteps(storage: KV = defaultStorage()): SetupStepMeta[] {
  return SETUP_STEPS.filter((s) => !isStepDone(s.id, storage));
}

export function markStepsDone(
  ids: SetupStepId[],
  storage: KV = defaultStorage(),
) {
  const state = load(storage);
  save(storage, {
    ...state,
    completed: [...new Set([...state.completed, ...ids])],
  });
}

export function snoozeSetup(storage: KV = defaultStorage(), now = Date.now()) {
  const state = load(storage);
  save(storage, {
    ...state,
    snoozed: {
      ids: missingSteps(storage).map((s) => s.id),
      until: now + SNOOZE_MS,
    },
  });
}

// ─── Once-per-session launch prompt ─────────────────────────────────────────
// Decided once and kept stable, so it's safe to read during render (React
// StrictMode renders twice — a flag flipped *in* render would make the second
// render skip the redirect). Cleared when the setup page opens, so leaving it
// ("Not now", finishing, or backing out) never loops back.

let sessionPrompt: boolean | null = null;

// A different person is watching — decide again for them.
onActiveProfileChange(() => {
  sessionPrompt = null;
});

export function shouldPromptThisSession(): boolean {
  if (sessionPrompt === null) sessionPrompt = shouldPromptSetup();
  return sessionPrompt;
}

/** Call from the setup page (in an effect) once it's on screen. */
export function setupPromptShown() {
  sessionPrompt = false;
}

/**
 * Should the catch-up flow open by itself? Yes if something is missing and
 * either the snooze expired or a step exists that wasn't missing when snoozed
 * (a newer release added it).
 */
export function shouldPromptSetup(
  storage: KV = defaultStorage(),
  now = Date.now(),
): boolean {
  const missing = missingSteps(storage);
  if (!missing.length) return false;
  const { snoozed } = load(storage);
  if (!snoozed || now >= snoozed.until) return true;
  return missing.some((s) => !snoozed.ids.includes(s.id));
}
