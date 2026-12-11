import type {
  MediaListCollection,
  MediaListEntry,
  MediaListGroup,
  MediaListStatus,
} from "@/lib/anilist/types";

/** Query payload: live collection plus cache provenance for offline UI. */
export type AnimeListsData = {
  collection: MediaListCollection;
  /** True when this payload came from durable local cache after a network failure (or as placeholder). */
  fromCache: boolean;
  cachedAt: number | null;
};

/** Standard AniList group labels for synthesized non-custom status groups. */
export const STATUS_GROUP_LABELS: Record<MediaListStatus, string> = {
  CURRENT: "Watching",
  REPEATING: "Rewatching",
  PLANNING: "Planning",
  COMPLETED: "Completed",
  PAUSED: "Paused",
  DROPPED: "Dropped",
};

/**
 * Determine whether a non-custom MediaListGroup corresponds to a given MediaListStatus.
 * Prefers authoritative `group.status` and falls back to normalized group name matching
 * for older cached snapshots that predate selecting `status`.
 */
export function groupMatchesStatus(
  group: MediaListGroup,
  status: MediaListStatus,
): boolean {
  if (group.isCustomList) return false;
  if (group.status != null) return group.status === status;

  const name = (group.name ?? "").trim().toLowerCase();
  if (!name) return false;

  switch (status) {
    case "CURRENT":
      return (
        name === "watching" ||
        name === "current" ||
        (name.includes("watching") && !name.includes("rewatch"))
      );
    case "REPEATING":
      return (
        name === "rewatching" ||
        name === "repeating" ||
        name.includes("rewatch") ||
        name.includes("repeat")
      );
    case "PLANNING":
      return name === "planning" || name.includes("plan");
    case "COMPLETED":
      return name === "completed" || name.includes("complet");
    case "PAUSED":
      return name === "paused" || name.includes("paus");
    case "DROPPED":
      return name === "dropped" || name.includes("drop");
  }
}

/** Check whether a split completed group name matches a show's format (e.g. "Completed TV"). */
function splitGroupMatchesFormat(groupName: string, format: string | null | undefined): boolean {
  if (!format) return false;
  const name = groupName.trim().toLowerCase();
  switch (format.toUpperCase()) {
    case "TV_SHORT":
      return name.includes("tv short");
    case "TV":
      return /\btv\b/.test(name) && !name.includes("tv short");
    case "MOVIE":
      return name.includes("movie");
    case "OVA":
      return /\bova\b/.test(name);
    case "ONA":
      return /\bona\b/.test(name);
    case "SPECIAL":
      return name.includes("special");
    case "MUSIC":
      return name.includes("music");
    default:
      return false;
  }
}

function entryMatches(
  entry: MediaListEntry,
  entryId: number | undefined,
  mediaId: number | undefined,
): boolean {
  return (
    (entryId != null && entry.id === entryId) ||
    (mediaId != null && entry.mediaId === mediaId)
  );
}

/** Resolve an entry's mediaId from a cached collection by entryId. */
export function findMediaIdInCollection(
  data: AnimeListsData | undefined,
  entryId: number | undefined,
): number | undefined {
  if (!data || entryId == null) return undefined;
  for (const group of data.collection.lists) {
    const found = group.entries.find((e) => e.id === entryId);
    if (found) return found.mediaId;
  }
  return undefined;
}

/**
 * Patch an entry in a cached MediaListCollection:
 * - Updates matching entries in place inside custom lists without removing or inserting.
 * - Moves entries across non-custom status groups when status changes, avoiding duplicates.
 * - Handles split completed lists by updating existing matches in place and inserting
 *   newly completed entries into at most one matching non-custom group.
 * - Synthesizes a new non-custom status group with the standard AniList label when no
 *   matching non-custom group exists yet.
 */
export function patchCollectionEntry(
  data: AnimeListsData | undefined,
  entryId: number | undefined,
  mediaId: number | undefined,
  patch: Partial<MediaListEntry>,
  serverEntry?: MediaListEntry,
): AnimeListsData | undefined {
  if (!data) return data;

  const effectiveEntryId = serverEntry?.id ?? entryId;
  const effectiveMediaId = serverEntry?.mediaId ?? mediaId;

  let existing: MediaListEntry | undefined;
  for (const group of data.collection.lists) {
    const found = group.entries.find((e) =>
      entryMatches(e, effectiveEntryId, effectiveMediaId),
    );
    if (found) {
      existing = found;
      break;
    }
  }

  const updatedEntry: MediaListEntry | undefined = serverEntry
    ? { ...serverEntry, media: serverEntry.media ?? existing?.media }
    : existing
      ? { ...existing, ...patch, media: existing.media }
      : undefined;

  if (!updatedEntry) {
    return data;
  }

  const targetStatus = updatedEntry.status;
  let placedInTargetGroup = false;

  const lists: MediaListGroup[] = data.collection.lists.map((group) => {
    if (group.isCustomList) {
      let changed = false;
      const entries = group.entries.map((e) => {
        if (!entryMatches(e, effectiveEntryId, effectiveMediaId)) return e;
        changed = true;
        return { ...updatedEntry, media: updatedEntry.media ?? e.media };
      });
      return changed ? { ...group, entries } : group;
    }

    const matchesTarget = groupMatchesStatus(group, targetStatus);
    if (!matchesTarget) {
      const entries = group.entries.filter(
        (e) => !entryMatches(e, effectiveEntryId, effectiveMediaId),
      );
      return entries.length === group.entries.length ? group : { ...group, entries };
    }

    // Non-custom group matching targetStatus: update in place if already present (deduplicating any extra match).
    let seenInGroup = false;
    const entries: MediaListEntry[] = [];
    for (const e of group.entries) {
      if (entryMatches(e, effectiveEntryId, effectiveMediaId)) {
        if (!seenInGroup) {
          seenInGroup = true;
          placedInTargetGroup = true;
          entries.push({ ...updatedEntry, media: updatedEntry.media ?? e.media });
        }
      } else {
        entries.push(e);
      }
    }
    return seenInGroup ? { ...group, entries } : group;
  });

  if (!placedInTargetGroup) {
    // Choose at most one matching non-custom group:
    // 1. Prefer a non-split matching group.
    // 2. Otherwise, if split completed lists match, prefer one matching the show's format.
    // 3. Otherwise, fall back to the first matching non-custom group.
    const matchingIndices: number[] = [];
    for (let i = 0; i < lists.length; i++) {
      if (groupMatchesStatus(lists[i], targetStatus)) {
        matchingIndices.push(i);
      }
    }

    let targetIndex = -1;
    if (matchingIndices.length > 0) {
      const nonSplit = matchingIndices.find((i) => !lists[i].isSplitCompletedList);
      if (nonSplit !== undefined) {
        targetIndex = nonSplit;
      } else {
        const byFormat = matchingIndices.find((i) =>
          splitGroupMatchesFormat(lists[i].name, updatedEntry.media?.format),
        );
        targetIndex = byFormat ?? matchingIndices[0];
      }
    }

    if (targetIndex >= 0) {
      const targetGroup = lists[targetIndex];
      lists[targetIndex] = {
        ...targetGroup,
        entries: [updatedEntry, ...targetGroup.entries],
      };
    } else {
      lists.push({
        name: STATUS_GROUP_LABELS[targetStatus],
        status: targetStatus,
        isCustomList: false,
        isSplitCompletedList: false,
        entries: [updatedEntry],
      });
    }
  }

  return {
    ...data,
    collection: { ...data.collection, lists },
    fromCache: false,
  };
}

/** Remove an entry by id from every group in the cached collection. */
export function removeCollectionEntry(
  data: AnimeListsData | undefined,
  entryId: number,
): AnimeListsData | undefined {
  if (!data) return data;
  return {
    ...data,
    collection: {
      ...data.collection,
      lists: data.collection.lists.map((g) => ({
        ...g,
        entries: g.entries.filter((e) => e.id !== entryId),
      })),
    },
    fromCache: false,
  };
}
