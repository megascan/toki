import { describe, expect, it } from "vitest";
import { setActiveProfileId } from "@/lib/profiles";
import {
  isStepDone,
  markStepsDone,
  missingSteps,
  SETUP_STEPS,
  setupPromptShown,
  shouldPromptSetup,
  shouldPromptThisSession,
  SNOOZE_MS,
  snoozeSetup,
  type KV,
} from "@/lib/setup";
import { createMemoryStorage, setTauriMode } from "@/test/tauri-mocks";

describe("lib/setup", () => {
  it("reports prefs as missing on fresh browser storage and treats taste-model as done outside Tauri", () => {
    setTauriMode(false);
    const storage = createMemoryStorage();

    expect(isStepDone("prefs", storage)).toBe(false);
    expect(isStepDone("taste-model", storage)).toBe(true);
    expect(missingSteps(storage).map((s) => s.id)).toEqual(["prefs"]);
  });

  it("reports both prefs and taste-model as missing in Tauri desktop mode", () => {
    setTauriMode(true);
    const storage = createMemoryStorage();

    expect(isStepDone("prefs", storage)).toBe(false);
    expect(isStepDone("taste-model", storage)).toBe(false);
    expect(missingSteps(storage).map((s) => s.id)).toEqual(SETUP_STEPS.map((s) => s.id));
  });

  it("treats prefs as already done when toki:prefs exists in storage", () => {
    setTauriMode(false);
    const storage = createMemoryStorage({
      "toki:prefs": JSON.stringify({ titleLanguage: "english" }),
    });

    expect(isStepDone("prefs", storage)).toBe(true);
    expect(missingSteps(storage)).toEqual([]);
    expect(shouldPromptSetup(storage)).toBe(false);
  });

  it("marks steps done and deduplicates completed ids", () => {
    setTauriMode(true);
    const storage = createMemoryStorage();

    markStepsDone(["prefs"], storage);
    markStepsDone(["prefs", "taste-model"], storage);

    expect(isStepDone("prefs", storage)).toBe(true);
    expect(isStepDone("taste-model", storage)).toBe(true);
    expect(missingSteps(storage)).toEqual([]);
    expect(shouldPromptSetup(storage)).toBe(false);

    const saved = JSON.parse(storage.getItem("toki:setup") ?? "{}") as { completed: string[] };
    expect(saved.completed).toEqual(["prefs", "taste-model"]);
  });

  it("prompts on missing steps and respects snooze until expiry", () => {
    setTauriMode(false);
    const storage = createMemoryStorage();
    const t0 = 1_700_000_000_000;

    expect(shouldPromptSetup(storage, t0)).toBe(true);

    snoozeSetup(storage, t0);
    expect(shouldPromptSetup(storage, t0 + 1_000)).toBe(false);
    expect(shouldPromptSetup(storage, t0 + SNOOZE_MS - 1)).toBe(false);
    expect(shouldPromptSetup(storage, t0 + SNOOZE_MS)).toBe(true);
  });

  it("re-prompts immediately when a new step appears that was not snoozed", () => {
    setTauriMode(false);
    const storage = createMemoryStorage();
    const t0 = 1_700_000_000_000;

    // Snooze while only `prefs` is missing (browser mode).
    snoozeSetup(storage, t0);
    expect(shouldPromptSetup(storage, t0 + 1_000)).toBe(false);

    // A second step (`taste-model`) becomes missing — beats the active snooze.
    setTauriMode(true);
    expect(shouldPromptSetup(storage, t0 + 1_000)).toBe(true);
  });

  it("handles corrupt JSON in storage gracefully", () => {
    setTauriMode(false);
    const storage = createMemoryStorage({
      "toki:setup": "{not-valid-json",
    });

    expect(isStepDone("prefs", storage)).toBe(false);
    expect(missingSteps(storage).map((s) => s.id)).toEqual(["prefs"]);
    expect(shouldPromptSetup(storage)).toBe(true);
  });

  it("swallows storage write errors without throwing", () => {
    const failingStorage: KV = {
      getItem: () => null,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };

    expect(() => markStepsDone(["prefs"], failingStorage)).not.toThrow();
    expect(() => snoozeSetup(failingStorage, 1_000)).not.toThrow();
  });

  it("keeps once-per-session prompt stable, clears on shown, and resets on profile change", () => {
    setTauriMode(false);
    setActiveProfileId(-101);
    expect(shouldPromptThisSession()).toBe(true);
    // Repeated reads (e.g. StrictMode double render) stay stable.
    expect(shouldPromptThisSession()).toBe(true);

    setupPromptShown();
    expect(shouldPromptThisSession()).toBe(false);

    // Switching active profile re-evaluates for the new profile.
    localStorage.setItem("toki:setup:-102", JSON.stringify({ completed: ["prefs"] }));
    setActiveProfileId(-102);
    expect(shouldPromptThisSession()).toBe(false);

    setActiveProfileId(-103);
    expect(shouldPromptThisSession()).toBe(true);
    setActiveProfileId(null);
  });
});
