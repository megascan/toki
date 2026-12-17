import { describe, expect, it, vi } from "vitest";
import {
  adoptUnscopedLocal,
  clearProfileLocal,
  copyProfileLocal,
  createLocalProfile,
  deleteProfile,
  getActiveProfileId,
  getProfiles,
  isLocalProfile,
  isValidPin,
  markSignedOut,
  onActiveProfileChange,
  profileSeed,
  profileStorage,
  renameProfile,
  scopedKey,
  setActiveProfileId,
  setProfilePin,
  upsertProfile,
  verifyProfilePin,
} from "@/lib/profiles";

describe("profiles", () => {
  it("manages AniList and local profiles and notifies active profile listeners", () => {
    upsertProfile({ id: 10, name: "Mina", avatar: "a.png" });
    const localId = createLocalProfile("  Guest  ");
    expect(localId).toBeLessThan(0);

    const list = getProfiles();
    expect(list).toHaveLength(2);
    expect(isLocalProfile(list[0])).toBe(false);
    expect(isLocalProfile(list[1])).toBe(true);
    expect(list[1].name).toBe("Guest");

    renameProfile(localId, "Renamed Guest");
    renameProfile(10, "Should Ignore AniList");
    expect(getProfiles().find((p) => p.id === localId)?.name).toBe("Renamed Guest");
    expect(getProfiles().find((p) => p.id === 10)?.name).toBe("Mina");

    markSignedOut(10);
    expect(getProfiles().find((p) => p.id === 10)?.signedOut).toBe(true);

    const onChange = vi.fn();
    const unsub = onActiveProfileChange(onChange);
    setActiveProfileId(10);
    setActiveProfileId(10); // no-op when unchanged
    expect(getActiveProfileId()).toBe(10);
    expect(onChange).toHaveBeenCalledTimes(1);
    unsub();

    deleteProfile(10);
    expect(getProfiles().map((p) => p.id)).toEqual([localId]);
  });

  it("scopes localStorage per profile, adopts unscoped keys, copies, seeds, and clears", () => {
    expect(scopedKey("toki:prefs", null)).toBe("toki:prefs");
    expect(scopedKey("toki:prefs", 42)).toBe("toki:prefs:42");

    setActiveProfileId(42);
    const kv = profileStorage();
    kv.setItem("toki:prefs", JSON.stringify({ audio: "dub" }));
    expect(localStorage.getItem("toki:prefs:42")).toBe(JSON.stringify({ audio: "dub" }));
    expect(kv.getItem("toki:prefs")).toBe(JSON.stringify({ audio: "dub" }));
    expect(profileSeed(42)).toEqual({ "toki:prefs": JSON.stringify({ audio: "dub" }) });

    // adoptUnscopedLocal moves unscoped keys without overwriting existing scoped keys
    localStorage.setItem("toki:prefs", JSON.stringify({ audio: "sub" }));
    localStorage.setItem("toki:setup", JSON.stringify({ completed: ["prefs"] }));
    adoptUnscopedLocal(42);
    expect(localStorage.getItem("toki:prefs")).toBeNull();
    expect(localStorage.getItem("toki:setup")).toBeNull();
    expect(localStorage.getItem("toki:prefs:42")).toBe(JSON.stringify({ audio: "dub" })); // kept existing
    expect(localStorage.getItem("toki:setup:42")).toBe(JSON.stringify({ completed: ["prefs"] })); // adopted

    // copyProfileLocal copies only missing keys to destination
    localStorage.setItem("toki:prefs:99", JSON.stringify({ audio: "sub" }));
    copyProfileLocal(42, 99);
    expect(localStorage.getItem("toki:prefs:99")).toBe(JSON.stringify({ audio: "sub" })); // not overwritten
    expect(localStorage.getItem("toki:setup:99")).toBe(JSON.stringify({ completed: ["prefs"] })); // copied

    clearProfileLocal(42);
    expect(localStorage.getItem("toki:prefs:42")).toBeNull();
    expect(localStorage.getItem("toki:setup:42")).toBeNull();
  });

  it("hashes profile PIN with PBKDF2 and enforces 5-attempt 30-second lockout", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:00:00Z"));

    upsertProfile({ id: 7, name: "PinUser", avatar: null });
    expect(isValidPin("1234")).toBe(true);
    expect(isValidPin("123")).toBe(false);
    expect(isValidPin("abcd")).toBe(false);

    // Unlocked profile always passes
    await expect(verifyProfilePin(7, "0000")).resolves.toEqual({ ok: true });

    await expect(setProfilePin(7, "12")).rejects.toThrow("4 digits");
    await setProfilePin(7, "4829");

    const stored = getProfiles().find((p) => p.id === 7);
    expect(stored?.pin?.salt).toBeTruthy();
    expect(stored?.pin?.hash).toBeTruthy();
    expect(stored?.pin?.hash).not.toContain("4829");

    // 4 wrong attempts -> not locked yet (retryInMs = 0)
    for (let i = 0; i < 4; i++) {
      await expect(verifyProfilePin(7, "0000")).resolves.toEqual({ ok: false, retryInMs: 0 });
    }

    // 5th wrong attempt -> 30-second cooldown
    await expect(verifyProfilePin(7, "0000")).resolves.toEqual({ ok: false, retryInMs: 30_000 });

    // Even the correct PIN is blocked during cooldown
    vi.advanceTimersByTime(10_000);
    await expect(verifyProfilePin(7, "4829")).resolves.toEqual({ ok: false, retryInMs: 20_000 });

    // After full 30s cooldown, correct PIN succeeds
    vi.advanceTimersByTime(20_000);
    await expect(verifyProfilePin(7, "4829")).resolves.toEqual({ ok: true });

    // Removing PIN unlocks profile
    await setProfilePin(7, null);
    expect(getProfiles().find((p) => p.id === 7)?.pin).toBeUndefined();
  });
});
