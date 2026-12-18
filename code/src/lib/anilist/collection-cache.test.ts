import { describe, expect, it } from "vitest";
import {
  findMediaIdInCollection,
  groupMatchesStatus,
  patchCollectionEntry,
  removeCollectionEntry,
  STATUS_GROUP_LABELS,
  type AnimeListsData,
} from "@/lib/anilist/collection-cache";
import type { Media, MediaListEntry, MediaListGroup, MediaListStatus } from "@/lib/anilist/types";

function makeMedia(id: number, format: string = "TV"): Media {
  return {
    id,
    idMal: id + 1000,
    type: "ANIME",
    format,
    status: "FINISHED",
    episodes: 12,
    chapters: null,
    duration: 24,
    genres: ["Action"],
    averageScore: 80,
    meanScore: 80,
    season: "SPRING",
    seasonYear: 2025,
    title: {
      romaji: `Show ${id}`,
      english: `Show ${id}`,
      native: `番組 ${id}`,
      userPreferred: `Show ${id}`,
    },
    coverImage: { large: null, medium: null, color: null },
    siteUrl: `https://anilist.co/anime/${id}`,
  };
}

function makeEntry(overrides: Partial<MediaListEntry> & { id: number; mediaId: number }): MediaListEntry {
  return {
    status: "CURRENT",
    score: 0,
    progress: 0,
    progressVolumes: null,
    repeat: 0,
    notes: null,
    private: false,
    updatedAt: 1700000000,
    startedAt: null,
    completedAt: null,
    media: makeMedia(overrides.mediaId),
    ...overrides,
  };
}

function makeCollection(lists: MediaListGroup[]): AnimeListsData {
  return {
    collection: {
      user: { id: 1, name: "Tester", avatar: { large: null, medium: null } },
      lists,
    },
    fromCache: false,
    cachedAt: null,
  };
}

describe("groupMatchesStatus", () => {
  it("matches by authoritative group.status first", () => {
    const customNamedGroup: MediaListGroup = {
      name: "My Renamed Queue",
      status: "PLANNING",
      isCustomList: false,
      isSplitCompletedList: false,
      entries: [],
    };
    expect(groupMatchesStatus(customNamedGroup, "PLANNING")).toBe(true);
    expect(groupMatchesStatus(customNamedGroup, "CURRENT")).toBe(false);
  });

  it("never matches custom lists", () => {
    const customList: MediaListGroup = {
      name: "Watching",
      status: "CURRENT",
      isCustomList: true,
      isSplitCompletedList: false,
      entries: [],
    };
    expect(groupMatchesStatus(customList, "CURRENT")).toBe(false);
  });

  it("falls back to group name matching for cached snapshots without status", () => {
    const watching: MediaListGroup = {
      name: "Watching",
      isCustomList: false,
      isSplitCompletedList: false,
      entries: [],
    };
    const rewatching: MediaListGroup = {
      name: "Rewatching",
      isCustomList: false,
      isSplitCompletedList: false,
      entries: [],
    };
    const planning: MediaListGroup = {
      name: "Planning",
      isCustomList: false,
      isSplitCompletedList: false,
      entries: [],
    };
    const completedTv: MediaListGroup = {
      name: "Completed TV",
      isCustomList: false,
      isSplitCompletedList: true,
      entries: [],
    };

    expect(groupMatchesStatus(watching, "CURRENT")).toBe(true);
    expect(groupMatchesStatus(watching, "REPEATING")).toBe(false);
    // Critical: "Rewatching" contains "watching", so it must NOT match CURRENT
    expect(groupMatchesStatus(rewatching, "CURRENT")).toBe(false);
    expect(groupMatchesStatus(rewatching, "REPEATING")).toBe(true);
    expect(groupMatchesStatus(planning, "PLANNING")).toBe(true);
    expect(groupMatchesStatus(completedTv, "COMPLETED")).toBe(true);
  });
});

describe("patchCollectionEntry", () => {
  it("updates progress, score, and notes in place inside standard and custom lists", () => {
    const entry = makeEntry({ id: 10, mediaId: 100, status: "CURRENT", progress: 3, score: 7, notes: "good" });
    const data = makeCollection([
      { name: "Watching", status: "CURRENT", isCustomList: false, isSplitCompletedList: false, entries: [entry] },
      { name: "Favorites", status: null, isCustomList: true, isSplitCompletedList: false, entries: [entry] },
    ]);

    const next = patchCollectionEntry(data, 10, 100, { progress: 4, score: 8.5, notes: "great" });
    expect(next).toBeDefined();
    expect(next!.collection.lists).toHaveLength(2);
    expect(next!.collection.lists[0].entries).toHaveLength(1);
    expect(next!.collection.lists[0].entries[0]).toMatchObject({ progress: 4, score: 8.5, notes: "great" });
    expect(next!.collection.lists[1].entries).toHaveLength(1);
    expect(next!.collection.lists[1].entries[0]).toMatchObject({ progress: 4, score: 8.5, notes: "great" });
  });

  it("moves entries across status groups (PLANNING -> CURRENT -> COMPLETED -> REPEATING) without duplicates", () => {
    const entry = makeEntry({ id: 10, mediaId: 100, status: "PLANNING", progress: 0 });
    let data: AnimeListsData | undefined = makeCollection([
      { name: "Watching", status: "CURRENT", isCustomList: false, isSplitCompletedList: false, entries: [] },
      { name: "Rewatching", status: "REPEATING", isCustomList: false, isSplitCompletedList: false, entries: [] },
      { name: "Planning", status: "PLANNING", isCustomList: false, isSplitCompletedList: false, entries: [entry] },
      { name: "Completed", status: "COMPLETED", isCustomList: false, isSplitCompletedList: false, entries: [] },
    ]);

    const transitions: Array<{ status: MediaListStatus; progress: number; expectedGroup: string }> = [
      { status: "CURRENT", progress: 1, expectedGroup: "Watching" },
      { status: "COMPLETED", progress: 12, expectedGroup: "Completed" },
      { status: "REPEATING", progress: 1, expectedGroup: "Rewatching" },
    ];

    for (const step of transitions) {
      data = patchCollectionEntry(data, 10, 100, { status: step.status, progress: step.progress });
      const totalOccurrences = data!.collection.lists.reduce(
        (sum, g) => sum + g.entries.filter((e) => e.id === 10).length,
        0,
      );
      expect(totalOccurrences).toBe(1);
      const target = data!.collection.lists.find((g) => g.name === step.expectedGroup);
      expect(target?.entries).toHaveLength(1);
      expect(target?.entries[0]).toMatchObject({ status: step.status, progress: step.progress });
    }
  });

  it("synthesizes a new non-custom group with standard AniList label when target status group is missing", () => {
    const entry = makeEntry({ id: 10, mediaId: 100, status: "CURRENT", progress: 5 });
    const data = makeCollection([
      { name: "Watching", status: "CURRENT", isCustomList: false, isSplitCompletedList: false, entries: [entry] },
    ]);

    // Move existing entry to DROPPED (not in collection.lists yet)
    const moved = patchCollectionEntry(data, 10, 100, { status: "DROPPED" });
    expect(moved!.collection.lists).toHaveLength(2);
    expect(moved!.collection.lists[0].entries).toHaveLength(0);
    expect(moved!.collection.lists[1]).toMatchObject({
      name: STATUS_GROUP_LABELS.DROPPED,
      status: "DROPPED",
      isCustomList: false,
      isSplitCompletedList: false,
    });
    expect(moved!.collection.lists[1].entries).toHaveLength(1);

    // Add brand-new entry with serverEntry into PAUSED (not in collection.lists yet)
    const serverEntry = makeEntry({ id: 20, mediaId: 200, status: "PAUSED", progress: 2 });
    const added = patchCollectionEntry(moved, serverEntry.id, serverEntry.mediaId, {}, serverEntry);
    const pausedGroup = added!.collection.lists.find((g) => g.status === "PAUSED");
    expect(pausedGroup).toMatchObject({
      name: STATUS_GROUP_LABELS.PAUSED,
      status: "PAUSED",
      isCustomList: false,
      isSplitCompletedList: false,
    });
    expect(pausedGroup!.entries).toHaveLength(1);
    expect(pausedGroup!.entries[0].id).toBe(20);
  });

  it("preserves custom list membership on status change and does not insert into unrelated custom lists", () => {
    const entry = makeEntry({ id: 10, mediaId: 100, status: "PLANNING" });
    const data = makeCollection([
      { name: "Planning", status: "PLANNING", isCustomList: false, isSplitCompletedList: false, entries: [entry] },
      { name: "Watching", status: "CURRENT", isCustomList: false, isSplitCompletedList: false, entries: [] },
      { name: "Favorites", status: null, isCustomList: true, isSplitCompletedList: false, entries: [entry] },
      { name: "Unrelated Custom", status: null, isCustomList: true, isSplitCompletedList: false, entries: [] },
    ]);

    const next = patchCollectionEntry(data, 10, 100, { status: "CURRENT", progress: 1 });
    expect(next!.collection.lists[0].entries).toHaveLength(0); // Planning
    expect(next!.collection.lists[1].entries).toHaveLength(1); // Watching
    expect(next!.collection.lists[2].entries).toHaveLength(1); // Favorites preserved & updated
    expect(next!.collection.lists[2].entries[0]).toMatchObject({ status: "CURRENT", progress: 1 });
    expect(next!.collection.lists[3].entries).toHaveLength(0); // Unrelated Custom untouched
  });

  it("handles split completed lists without duplicating entries", () => {
    const tvEntry = makeEntry({ id: 10, mediaId: 100, status: "CURRENT", progress: 11, media: makeMedia(100, "TV") });
    const existingMovie = makeEntry({
      id: 11,
      mediaId: 101,
      status: "COMPLETED",
      progress: 1,
      media: makeMedia(101, "MOVIE"),
    });
    const data = makeCollection([
      { name: "Watching", status: "CURRENT", isCustomList: false, isSplitCompletedList: false, entries: [tvEntry] },
      { name: "Completed TV", status: "COMPLETED", isCustomList: false, isSplitCompletedList: true, entries: [] },
      {
        name: "Completed Movie",
        status: "COMPLETED",
        isCustomList: false,
        isSplitCompletedList: true,
        entries: [existingMovie],
      },
      { name: "Best Of", status: null, isCustomList: true, isSplitCompletedList: false, entries: [tvEntry, existingMovie] },
    ]);

    // 1. Finishing TV entry inserts into at most one split completed group (Completed TV)
    const afterFinish = patchCollectionEntry(data, 10, 100, { status: "COMPLETED", progress: 12 });
    const completedTv = afterFinish!.collection.lists.find((g) => g.name === "Completed TV")!;
    const completedMovie = afterFinish!.collection.lists.find((g) => g.name === "Completed Movie")!;
    const bestOf = afterFinish!.collection.lists.find((g) => g.name === "Best Of")!;

    expect(completedTv.entries.map((e) => e.id)).toEqual([10]);
    expect(completedMovie.entries.map((e) => e.id)).toEqual([11]);
    expect(bestOf.entries.find((e) => e.id === 10)?.status).toBe("COMPLETED");

    // 2. Updating existing completed movie in place does NOT duplicate into Completed TV
    const afterScore = patchCollectionEntry(afterFinish, 11, 101, { score: 9 });
    const completedTvAfter = afterScore!.collection.lists.find((g) => g.name === "Completed TV")!;
    const completedMovieAfter = afterScore!.collection.lists.find((g) => g.name === "Completed Movie")!;
    expect(completedTvAfter.entries.map((e) => e.id)).toEqual([10]);
    expect(completedMovieAfter.entries.map((e) => e.id)).toEqual([11]);
    expect(completedMovieAfter.entries[0].score).toBe(9);
  });
});

describe("removeCollectionEntry & findMediaIdInCollection", () => {
  it("resolves mediaId from cached collection and removes entry from all groups", () => {
    const entry = makeEntry({ id: 42, mediaId: 420, status: "CURRENT" });
    const other = makeEntry({ id: 99, mediaId: 990, status: "CURRENT" });
    const data = makeCollection([
      { name: "Watching", status: "CURRENT", isCustomList: false, isSplitCompletedList: false, entries: [entry, other] },
      { name: "Favorites", status: null, isCustomList: true, isSplitCompletedList: false, entries: [entry] },
    ]);

    expect(findMediaIdInCollection(data, 42)).toBe(420);
    expect(findMediaIdInCollection(data, 9999)).toBeUndefined();

    const afterRemove = removeCollectionEntry(data, 42);
    expect(afterRemove!.collection.lists[0].entries.map((e) => e.id)).toEqual([99]);
    expect(afterRemove!.collection.lists[1].entries).toHaveLength(0);
  });
});
