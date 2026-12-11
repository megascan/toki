/**
 * A local profile's anime list (lib/profiles.ts): the same entries an AniList
 * list has, kept only on this computer — plugin-store on desktop, localStorage
 * in the browser preview. lib/anilist/hooks.ts reads and writes here instead of
 * AniList when a local profile is active, so every page works unchanged.
 *
 * Each entry carries a snapshot of its show (title, cover, episodes, airing)
 * so the library renders offline. Snapshots refresh from AniList's public
 * catalogue now and then, anonymously — the same requests any show page makes,
 * with no token, so nothing ties them to you.
 *
 * Scores are POINT_10_DECIMAL (0–10, one decimal), entry ids are the media id
 * (one entry per show).
 */
import { Store } from "@tauri-apps/plugin-store";
import { fetchMediaSummaries, mediaSummary, type SaveListInput } from "@/lib/anilist/api";
import type {
  FuzzyDate,
  Media,
  MediaListCollection,
  MediaListEntry,
  MediaListStatus,
  ScoreFormat,
} from "@/lib/anilist/types";
import { inTauri } from "@/lib/secrets";

export const LOCAL_SCORE_FORMAT: ScoreFormat = "POINT_10_DECIMAL";

const STORE_FILE = "toki-local.json";
const LS_PREFIX = "toki:local:list:";
/** Show snapshots refresh from the public catalogue at most this often. */
const REFRESH_MS = 6 * 60 * 60_000;

type LocalList = { version: 1; entries: MediaListEntry[]; refreshedAt: number };

const EMPTY = (): LocalList => ({ version: 1, entries: [], refreshedAt: 0 });

const storeKey = (profileId: number) => `list:${profileId}`;

async function store(): Promise<Store | null> {
  return inTauri() ? Store.load(STORE_FILE) : null;
}

async function load(profileId: number): Promise<LocalList> {
  const s = await store();
  let raw: LocalList | null = null;
  if (s) {
    raw = (await s.get<LocalList>(storeKey(profileId))) ?? null;
  } else {
    const stored = localStorage.getItem(LS_PREFIX + profileId);
    if (stored != null) {
      try {
        raw = JSON.parse(stored) as LocalList | null;
      } catch {
        return EMPTY();
      }
    }
  }
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.entries)) return EMPTY();
  return { version: 1, entries: raw.entries, refreshedAt: typeof raw.refreshedAt === "number" ? raw.refreshedAt : 0 };
}

async function save(profileId: number, list: LocalList): Promise<void> {
  const s = await store();
  if (!s) {
    localStorage.setItem(LS_PREFIX + profileId, JSON.stringify(list));
    return;
  }
  await s.set(storeKey(profileId), list);
  await s.save();
}

// Read-modify-write per profile, one at a time (a +1 and a score change can race).
const locks = new Map<number, Promise<unknown>>();

function withLock<T>(profileId: number, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(profileId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  locks.set(profileId, next.catch(() => undefined));
  return next;
}

// ─── Reads ──────────────────────────────────────────────────────────────────

export async function getLocalEntries(profileId: number): Promise<MediaListEntry[]> {
  return (await load(profileId)).entries;
}

export async function getLocalEntry(profileId: number, mediaId: number): Promise<MediaListEntry | null> {
  return (await load(profileId)).entries.find((e) => e.mediaId === mediaId) ?? null;
}

/** Status groups named the way AniList names them, so list code treats both alike. */
const GROUPS: Array<[MediaListStatus, string]> = [
  ["CURRENT", "Watching"],
  ["REPEATING", "Rewatching"],
  ["PLANNING", "Planning"],
  ["COMPLETED", "Completed"],
  ["PAUSED", "Paused"],
  ["DROPPED", "Dropped"],
];

export async function getLocalCollection(profileId: number, name: string): Promise<MediaListCollection> {
  const { entries } = await load(profileId);
  return {
    user: { id: profileId, name, avatar: { large: null, medium: null } },
    lists: GROUPS.map(([status, label]) => ({
      name: label,
      isCustomList: false,
      isSplitCompletedList: false,
      entries: entries.filter((e) => e.status === status),
    })),
  };
}

// ─── Writes ─────────────────────────────────────────────────────────────────

const nowSec = () => Math.floor(Date.now() / 1000);

const hasDate = (d: FuzzyDate | null | undefined) => Boolean(d?.year);

export function blankEntry(media: Media): MediaListEntry {
  return {
    id: media.id,
    mediaId: media.id,
    status: "PLANNING",
    score: 0,
    progress: 0,
    progressVolumes: null,
    repeat: 0,
    notes: null,
    private: false,
    updatedAt: nowSec(),
    startedAt: null,
    completedAt: null,
    media: mediaSummary(media),
  };
}

/** What AniList does on its side of a save: dates on start/finish, rewatch count. */
export function applySave(base: MediaListEntry, input: SaveListInput, now = new Date()): MediaListEntry {
  const status = input.status ?? base.status;
  const next: MediaListEntry = {
    ...base,
    status,
    progress: Math.max(0, Math.floor(input.progress ?? base.progress)),
    score: Math.min(10, Math.max(0, Math.round((input.score ?? base.score) * 10) / 10)),
    notes: input.notes !== undefined ? input.notes || null : base.notes,
    updatedAt: Math.floor(now.getTime() / 1000),
  };
  const day: FuzzyDate = { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() };
  if (status !== base.status) {
    if ((status === "CURRENT" || status === "COMPLETED") && !hasDate(next.startedAt)) next.startedAt = day;
    if (status === "COMPLETED" && !hasDate(next.completedAt)) next.completedAt = day;
    if (status === "COMPLETED" && base.status === "REPEATING") next.repeat = (base.repeat ?? 0) + 1;
  }
  return next;
}

/**
 * Add or update an entry. A new show needs its summary: pass it if the caller
 * already has it, otherwise it's looked up (anonymously) by id.
 */
export function saveLocalEntry(
  profileId: number,
  input: SaveListInput,
  media?: Media | null,
): Promise<MediaListEntry> {
  return withLock(profileId, async () => {
    const list = await load(profileId);
    const at = list.entries.findIndex(
      (e) => (input.id != null && e.id === input.id) || (input.mediaId != null && e.mediaId === input.mediaId),
    );
    let base: MediaListEntry;
    if (at >= 0) {
      base = list.entries[at];
    } else {
      if (!input.mediaId) throw new Error("That entry isn't on this list anymore.");
      const found =
        media && media.id === input.mediaId
          ? media
          : (await fetchMediaSummaries([input.mediaId]).catch(() => []))[0];
      if (!found) throw new Error("Couldn't look up that show. Check your connection and try again.");
      // Starts as Planning, so adding straight to Watching stamps the start date.
      base = blankEntry(found);
    }
    const next = applySave(base, input);
    const entries = [...list.entries];
    if (at >= 0) entries[at] = next;
    else entries.unshift(next);
    await save(profileId, { ...list, entries });
    return next;
  });
}

export function deleteLocalEntry(profileId: number, entryId: number): Promise<boolean> {
  return withLock(profileId, async () => {
    const list = await load(profileId);
    const entries = list.entries.filter((e) => e.id !== entryId);
    if (entries.length === list.entries.length) return false;
    await save(profileId, { ...list, entries });
    return true;
  });
}

export type MergeResult = { added: number; updated: number; skipped: number };

/**
 * Bring imported entries in. Shows already on the list are kept unless
 * `replace` (then the import wins). Ids are normalised to the media id.
 */
export function mergeLocalEntries(
  profileId: number,
  incoming: MediaListEntry[],
  { replace }: { replace: boolean },
): Promise<MergeResult> {
  return withLock(profileId, async () => {
    const list = await load(profileId);
    const byMedia = new Map(list.entries.map((e) => [e.mediaId, e] as const));
    const result: MergeResult = { added: 0, updated: 0, skipped: 0 };
    for (const raw of incoming) {
      const e: MediaListEntry = { ...raw, id: raw.mediaId, media: mediaSummary(raw.media) };
      if (!byMedia.has(e.mediaId)) result.added++;
      else if (replace) result.updated++;
      else {
        result.skipped++;
        continue;
      }
      byMedia.set(e.mediaId, e);
    }
    await save(profileId, { ...list, entries: [...byMedia.values()] });
    return result;
  });
}

export function clearLocalList(profileId: number): Promise<void> {
  return withLock(profileId, async () => {
    const s = await store();
    if (s) {
      await s.delete(storeKey(profileId));
      await s.save();
    } else {
      localStorage.removeItem(LS_PREFIX + profileId);
    }
  });
}

// ─── Show snapshots ─────────────────────────────────────────────────────────

const refreshing = new Map<number, Promise<boolean>>();

/**
 * Refresh every entry's show snapshot (new episodes, airing times, English
 * titles) when it's older than REFRESH_MS. Resolves true if anything was
 * rewritten. Offline just rejects; the snapshots stay as they were.
 */
export function refreshLocalMedia(profileId: number, { force = false } = {}): Promise<boolean> {
  const running = refreshing.get(profileId);
  if (running) return running;
  const job = (async () => {
    const list = await load(profileId);
    if (!list.entries.length || (!force && Date.now() - list.refreshedAt < REFRESH_MS)) return false;
    const requestedIds = [...new Set(list.entries.map((e) => e.mediaId))];
    const fresh = new Map((await fetchMediaSummaries(requestedIds)).map((m) => [m.id, m]));
    const allReturned = requestedIds.every((id) => fresh.has(id));
    return withLock(profileId, async () => {
      const current = await load(profileId);
      if (!current.entries.length) return false;
      let updated = false;
      const entries = current.entries.map((e) => {
        const m = fresh.get(e.mediaId);
        if (!m) return e;
        updated = true;
        return { ...e, media: mediaSummary(m) };
      });
      if (!updated && !allReturned) return false;
      await save(profileId, {
        ...current,
        entries,
        refreshedAt: allReturned ? Date.now() : current.refreshedAt,
      });
      return updated || allReturned;
    });
  })().finally(() => refreshing.delete(profileId));
  refreshing.set(profileId, job);
  return job;
}
