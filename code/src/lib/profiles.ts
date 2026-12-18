/**
 * Profiles: who's watching. One profile = one AniList account (AniList is the
 * identity and the list's source of truth), so a household can share one Toki
 * install the way it shares a Netflix account.
 *
 * Or a local profile: no account and no sign-in. Its list never leaves this
 * computer (lib/local-list.ts). Local ids are negative, so they can never
 * collide with an AniList user id in any per-profile key.
 *
 * - The registry (id, name, avatar) lives in localStorage: not secret, and
 *   prefs/setup need the active profile synchronously at render time.
 * - Tokens live per profile in the OS keyring (lib/anilist/auth.ts).
 * - Local per-person data (prefs, setup, discovery) is namespaced with
 *   `scopedKey()`. With no profile active the key is unscoped — that's where
 *   first-run onboarding writes before sign-in; `adoptUnscoped` hands it to the
 *   first profile.
 *
 * Device-level things (player path, title maps, volume, sidebar) stay shared.
 */
import { useSyncExternalStore } from "react";
import { runtimeLocalStorage } from "@/lib/runtime";
import type { KV } from "@/lib/setup";

export type Profile = {
  /** AniList user id, or a negative id for a local profile. */
  id: number;
  /** Absent on profiles saved before local profiles existed (all AniList). */
  kind?: "anilist" | "local";
  name: string;
  avatar: string | null;
  addedAt: number;
  /** Token expired or was revoked — the profile stays, it just needs a fresh sign-in. */
  signedOut?: boolean;
  /** Optional profile lock (see "Profile PIN" below). */
  pin?: PinHash;
};

type PinHash = { salt: string; hash: string };

const KEY = "toki:profiles";

let cache: Profile[] | null = null;
let activeId: number | null = null;
const listeners = new Set<() => void>();
const activeListeners = new Set<() => void>();
const persistentActiveListeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

function read(): Profile[] {
  if (cache) return cache;
  try {
    const raw = JSON.parse(runtimeLocalStorage()?.getItem(KEY) ?? "null") as Profile[] | null;
    cache = Array.isArray(raw) ? raw.filter((p) => Number.isInteger(p?.id) && (p.id > 0 || isLocalProfile(p))) : [];
  } catch {
    cache = [];
  }
  return cache;
}

function write(next: Profile[]) {
  cache = next;
  try {
    runtimeLocalStorage()?.setItem(KEY, JSON.stringify(next));
  } catch {
    // Keep the in-memory list for this session.
  }
  emit();
}

export function getProfiles(): Profile[] {
  return read();
}

export function useProfiles(): Profile[] {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    read,
  );
}

/** Add a profile, or refresh an existing one's name/avatar and mark it signed in. */
export function upsertProfile(p: { id: number; name: string; avatar: string | null }) {
  const list = read();
  const existing = list.find((x) => x.id === p.id);
  if (existing) {
    if (existing.name === p.name && existing.avatar === p.avatar && !existing.signedOut) return;
    write(list.map((x) => (x.id === p.id ? { ...x, name: p.name, avatar: p.avatar, signedOut: false } : x)));
  } else {
    write([...list, { ...p, addedAt: Date.now() }]);
  }
}

export function isLocalProfile(p: Pick<Profile, "id" | "kind"> | null | undefined): boolean {
  return p?.kind === "local" && p.id < 0;
}

export const MAX_NAME_LENGTH = 40;

/** A new local profile; returns its id. */
export function createLocalProfile(name: string): number {
  const list = read();
  let id: number;
  do id = -(1 + Math.floor(Math.random() * 2 ** 31));
  while (list.some((p) => p.id === id));
  const clean = name.trim().slice(0, MAX_NAME_LENGTH) || "Me";
  write([...list, { id, kind: "local", name: clean, avatar: null, addedAt: Date.now() }]);
  return id;
}

/** Local profiles name themselves (AniList ones follow their AniList name). */
export function renameProfile(id: number, name: string) {
  const clean = name.trim().slice(0, MAX_NAME_LENGTH);
  if (!clean) return;
  write(read().map((x) => (x.id === id && isLocalProfile(x) ? { ...x, name: clean } : x)));
}

export function markSignedOut(id: number) {
  write(read().map((x) => (x.id === id ? { ...x, signedOut: true } : x)));
}

export function deleteProfile(id: number) {
  write(read().filter((x) => x.id !== id));
}

// ─── Active profile ─────────────────────────────────────────────────────────
// Owned by AuthProvider (it pairs the id with the profile's token); everything
// else just reads it.

export function getActiveProfileId(): number | null {
  return activeId;
}

export function setActiveProfileId(id: number | null) {
  if (id === activeId) return;
  activeId = id;
  for (const l of persistentActiveListeners) l();
  for (const l of activeListeners) l();
}

/** For module-level caches (prefs, setup) that must reset when the profile changes. */
export function onActiveProfileChange(l: () => void, opts?: { persistent?: boolean }): () => void {
  const target = opts?.persistent ? persistentActiveListeners : activeListeners;
  target.add(l);
  return () => target.delete(l);
}

// ─── Per-profile local storage ──────────────────────────────────────────────

export function scopedKey(key: string, id: number | null = activeId): string {
  return id == null ? key : `${key}:${id}`;
}

/** localStorage, namespaced to the active profile (keys resolved per call). */
export function profileStorage(): KV {
  return {
    getItem: (k) => runtimeLocalStorage()?.getItem(scopedKey(k)) ?? null,
    setItem: (k, v) => runtimeLocalStorage()?.setItem(scopedKey(k), v),
  };
}

/** localStorage keys that hold per-profile data. */
export const PROFILE_LS_KEYS = ["toki:prefs", "toki:setup"] as const;

/** A profile's prefs and setup, handed to a newly paired device so it doesn't re-ask them. */
export function profileSeed(id: number): Record<string, string> {
  const seed: Record<string, string> = {};
  const ls = runtimeLocalStorage();
  if (!ls) return seed;
  for (const key of PROFILE_LS_KEYS) {
    const v = ls.getItem(scopedKey(key, id));
    if (v != null) seed[key] = v;
  }
  return seed;
}

/** Move unscoped (pre-profiles / pre-sign-in) localStorage data to a profile. */
export function adoptUnscopedLocal(id: number) {
  const ls = runtimeLocalStorage();
  if (!ls) return;
  for (const key of PROFILE_LS_KEYS) {
    try {
      const v = ls.getItem(key);
      if (v == null) continue;
      if (ls.getItem(scopedKey(key, id)) == null) ls.setItem(scopedKey(key, id), v);
      ls.removeItem(key);
    } catch {
      // Best effort: worst case this person picks their prefs again.
    }
  }
}

/** Copy one profile's localStorage data to another that has none yet (moving a local profile to AniList). */
export function copyProfileLocal(from: number, to: number) {
  const ls = runtimeLocalStorage();
  if (!ls) return;
  for (const key of PROFILE_LS_KEYS) {
    try {
      const v = ls.getItem(scopedKey(key, from));
      if (v != null && ls.getItem(scopedKey(key, to)) == null) ls.setItem(scopedKey(key, to), v);
    } catch {
      // Best effort.
    }
  }
}

export function clearProfileLocal(id: number) {
  const ls = runtimeLocalStorage();
  if (!ls) return;
  for (const key of PROFILE_LS_KEYS) {
    try {
      ls.removeItem(scopedKey(key, id));
    } catch {
      // ignore
    }
  }
}

// ─── Profile PIN ────────────────────────────────────────────────────────────
// A household lock, like Netflix's: it keeps a sibling out of your list and
// recommendations, not an attacker out of your computer (anyone with this OS
// account can reach the keyring and local storage anyway). Stored as a salted
// PBKDF2 hash so the digits themselves never sit on disk. Signing in to the
// profile's AniList account again clears it ("Forgot PIN?").

export const PIN_LENGTH = 4;
const PIN_ITERATIONS = 100_000;
const MAX_TRIES = 5;
const COOLDOWN_MS = 30_000;

const toB64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export function isValidPin(pin: string): boolean {
  return new RegExp(`^\\d{${PIN_LENGTH}}$`).test(pin);
}

async function derive(pin: string, salt: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations: PIN_ITERATIONS },
    key,
    256,
  );
  return toB64(new Uint8Array(bits));
}

export async function setProfilePin(id: number, pin: string | null) {
  if (pin != null && !isValidPin(pin)) throw new Error(`A PIN is ${PIN_LENGTH} digits.`);
  let next: PinHash | undefined;
  if (pin != null) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    next = { salt: toB64(salt), hash: await derive(pin, salt) };
  }
  write(read().map((x) => (x.id === id ? { ...x, pin: next } : x)));
  tries.delete(id);
}

// Wrong guesses per profile, in memory: after MAX_TRIES, wait COOLDOWN_MS.
const tries = new Map<number, { count: number; until: number }>();

export type PinCheck = { ok: true } | { ok: false; retryInMs: number };

/** True for an unlocked profile. */
export async function verifyProfilePin(id: number, pin: string, now = Date.now()): Promise<PinCheck> {
  const profile = read().find((x) => x.id === id);
  if (!profile?.pin) return { ok: true };
  const t = tries.get(id) ?? { count: 0, until: 0 };
  if (now < t.until) return { ok: false, retryInMs: t.until - now };
  const ok = isValidPin(pin) && (await derive(pin, fromB64(profile.pin.salt))) === profile.pin.hash;
  if (ok) {
    tries.delete(id);
    return { ok: true };
  }
  const count = t.count + 1;
  const locked = count >= MAX_TRIES;
  tries.set(id, { count: locked ? 0 : count, until: locked ? now + COOLDOWN_MS : 0 });
  return { ok: false, retryInMs: locked ? COOLDOWN_MS : 0 };
}

/** Reset profile cache, active profile, non-persistent listeners, and PIN attempts (intended for tests). */
export function resetProfiles(): void {
  const hadActive = activeId !== null;
  cache = null;
  activeId = null;
  listeners.clear();
  activeListeners.clear();
  tries.clear();
  if (hadActive) {
    for (const l of persistentActiveListeners) l();
  }
}
