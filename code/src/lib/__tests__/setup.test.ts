import { describe, expect, it } from "vitest";
import { setActiveProfileId } from "@/lib/profiles";
import {
  isStepDone,
  markStepsDone,
  missingSteps,
  setupPromptShown,
  shouldPromptSetup,
  shouldPromptThisSession,
  SNOOZE_MS,
  snoozeSetup,
  type KV,
} from "@/lib/setup";
import { enableTauri } from "@/test/harness";

function memKv(initial: Record<string, string> = {}): KV {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
  };
}

describe("setup", () => {
  it("tracks completed and alreadyDone steps (browser vs Tauri)", () => {
    const kv = memKv();
    // Outside Tauri, taste-model is alreadyDone, only prefs is missing
    expect(missingSteps(kv).map((s) => s.id)).toEqual(["prefs"]);
    expect(isStepDone("taste-model", kv)).toBe(true);

    // Pre-existing toki:prefs marks prefs as alreadyDone
    const kvWithPrefs = memKv({ "toki:prefs": "{}" });
    expect(missingSteps(kvWithPrefs)).toEqual([]);

    // Inside Tauri, both prefs and taste-model are missing until marked done
    enableTauri();
    expect(missingSteps(kv).map((s) => s.id)).toEqual(["prefs", "taste-model"]);
    markStepsDone(["prefs"], kv);
    expect(missingSteps(kv).map((s) => s.id)).toEqual(["taste-model"]);
  });

  it("snoozes missing steps until SNOOZE_MS expires or a new unsnoozed step appears", () => {
    const kv = memKv();
    const t0 = 1_700_000_000_000;
    expect(shouldPromptSetup(kv, t0)).toBe(true);

    snoozeSetup(kv, t0);
    expect(shouldPromptSetup(kv, t0 + 1000)).toBe(false);
    expect(shouldPromptSetup(kv, t0 + SNOOZE_MS - 1)).toBe(false);
    expect(shouldPromptSetup(kv, t0 + SNOOZE_MS)).toBe(true);

    // If a new step becomes missing (e.g. taste-model in Tauri), snooze does not hide it
    enableTauri();
    expect(shouldPromptSetup(kv, t0 + 1000)).toBe(true);
  });

  it("caches session prompt decision until setupPromptShown or active profile change", () => {
    setActiveProfileId(1);
    expect(shouldPromptThisSession()).toBe(true);
    setupPromptShown();
    expect(shouldPromptThisSession()).toBe(false);

    // Switching profile resets sessionPrompt
    setActiveProfileId(2);
    expect(shouldPromptThisSession()).toBe(true);
  });
});
