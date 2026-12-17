/**
 * Watching preferences, picked in onboarding and editable in Settings.
 * - formats: what discovery recommends (series, movies, …)
 * - audio: sub or dub, passed to ani-cli when playing
 * - titleLanguage: how every title in the app is shown
 * - pauseOnBlur: pause the in-app player when the window loses focus
 *
 * Read synchronously (titles render everywhere), so this is localStorage with
 * an in-memory cache — UI preferences, not secrets. Per profile (lib/profiles).
 */
import { useSyncExternalStore } from "react";
import { onActiveProfileChange, scopedKey } from "@/lib/profiles";
import { runtimeLocalStorage } from "@/lib/runtime";

export type FormatPref = "TV" | "MOVIE" | "OVA" | "SHORT";
export type AudioPref = "sub" | "dub";
/** "anilist" = whatever the user picked on AniList (userPreferred). */
export type TitleLanguage = "anilist" | "english" | "romaji" | "native";

export type WatchPrefs = {
  formats: FormatPref[];
  audio: AudioPref;
  titleLanguage: TitleLanguage;
  pauseOnBlur: boolean;
};

export const DEFAULT_PREFS: WatchPrefs = {
  formats: ["TV", "MOVIE", "OVA", "SHORT"],
  audio: "sub",
  titleLanguage: "anilist",
  pauseOnBlur: false,
};

/** AniList `MediaFormat` values each preference covers. */
const FORMAT_MAP: Record<FormatPref, string[]> = {
  TV: ["TV"],
  MOVIE: ["MOVIE"],
  OVA: ["OVA", "ONA", "SPECIAL"],
  SHORT: ["TV_SHORT"],
};

const KEY = "toki:prefs";
let cache: WatchPrefs | null = null;
const listeners = new Set<() => void>();

function handleActiveProfileChange() {
  cache = null;
  for (const l of listeners) l();
}

onActiveProfileChange(handleActiveProfileChange, { persistent: true });

function read(): WatchPrefs {
  if (cache) return cache;
  try {
    const raw = JSON.parse(runtimeLocalStorage()?.getItem(scopedKey(KEY)) ?? "null") as Partial<WatchPrefs> | null;
    cache = { ...DEFAULT_PREFS, ...raw };
    if (!cache.formats?.length) cache.formats = DEFAULT_PREFS.formats;
  } catch {
    cache = DEFAULT_PREFS;
  }
  return cache;
}

export function getPrefs(): WatchPrefs {
  return read();
}

export function setPrefs(patch: Partial<WatchPrefs>): WatchPrefs {
  const next = { ...read(), ...patch };
  if (!next.formats.length) next.formats = DEFAULT_PREFS.formats;
  cache = next;
  try {
    runtimeLocalStorage()?.setItem(scopedKey(KEY), JSON.stringify(next));
  } catch {
    // Storage full / disabled: keep the in-memory value for this session.
  }
  for (const l of listeners) l();
  return next;
}

export function usePrefs(): WatchPrefs {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    read,
  );
}

/** Does this AniList format pass the user's format preference? Unknown formats always pass. */
export function formatAllowed(format: string | null | undefined, prefs: WatchPrefs = read()): boolean {
  if (!format) return true;
  const known = Object.values(FORMAT_MAP).flat();
  if (!known.includes(format)) return true; // e.g. MUSIC — not something the prefs speak to
  return prefs.formats.some((f) => FORMAT_MAP[f].includes(format));
}

/** Reset cached preferences and listeners while keeping profile-change invalidation active (intended for tests). */
export function resetPrefs(): void {
  cache = null;
  listeners.clear();
  onActiveProfileChange(handleActiveProfileChange, { persistent: true });
}
