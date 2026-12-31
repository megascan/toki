import type { MediaListStatus } from "@/lib/anilist/types";

export type SetupSearch = { all?: boolean; from?: string };

export function parseSetupSearch(search: Record<string, unknown>): SetupSearch {
  return {
    all: search.all === true || search.all === "1" || search.all === 1 ? true : undefined,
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

/** Tab order — active statuses first. */
export const LIBRARY_STATUSES: MediaListStatus[] = [
  "CURRENT",
  "REPEATING",
  "PLANNING",
  "COMPLETED",
  "PAUSED",
  "DROPPED",
];

export type LibrarySearch = { status?: MediaListStatus };

export function parseLibrarySearch(search: Record<string, unknown>): LibrarySearch {
  const s = search.status;
  return typeof s === "string" && (LIBRARY_STATUSES as string[]).includes(s)
    ? { status: s as MediaListStatus }
    : {};
}

export const SETTINGS_TABS = [
  "account",
  "watching",
  "player",
  "discovery",
  "devices",
  "about",
] as const;

export type SettingsTab = (typeof SETTINGS_TABS)[number];
export type SettingsSearch = { tab?: SettingsTab };

export function parseSettingsSearch(search: Record<string, unknown>): SettingsSearch {
  const tab = search.tab;
  return {
    tab: typeof tab === "string" && (SETTINGS_TABS as readonly string[]).includes(tab)
      ? (tab as SettingsTab)
      : undefined,
  };
}
