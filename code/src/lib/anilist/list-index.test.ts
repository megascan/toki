/// <reference types="node" />
import assert from "node:assert/strict";
import test from "node:test";
import {
  type AnimeListsData,
  type DerivedListIndex,
  deriveListIndex,
  STATUS_ORDER,
} from "./list-index.ts";
import type {
  Media,
  MediaListEntry,
  MediaListGroup,
  MediaListStatus,
} from "./types.ts";

function makeMedia(id: number): Media {
  return {
    id,
    idMal: null,
    type: "ANIME",
    format: "TV",
    status: "FINISHED",
    episodes: 12,
    chapters: null,
    duration: 24,
    genres: ["Action"],
    averageScore: 80,
    meanScore: 80,
    season: "SPRING",
    seasonYear: 2024,
    title: {
      romaji: `Show ${id}`,
      english: `Show ${id}`,
      native: null,
      userPreferred: `Show ${id}`,
    },
    coverImage: { large: null, medium: null, color: null },
    siteUrl: null,
  };
}

function makeEntry(
  id: number,
  mediaId: number,
  status: MediaListStatus,
  updatedAt: number | null,
  progress = 0,
): MediaListEntry {
  return {
    id,
    mediaId,
    status,
    score: 0,
    progress,
    progressVolumes: null,
    repeat: 0,
    notes: null,
    private: false,
    updatedAt,
    startedAt: null,
    completedAt: null,
    media: makeMedia(mediaId),
  };
}

function makeData(lists: MediaListGroup[]): AnimeListsData {
  return {
    collection: {
      user: { id: 1, name: "tester", avatar: { large: null, medium: null } },
      lists,
    },
    fromCache: false,
    cachedAt: null,
  };
}

/** Exact legacy implementation for equivalence testing. */
function legacyDeriveListIndex(
  data: AnimeListsData | undefined,
): DerivedListIndex {
  const byStatus = new Map<MediaListStatus, MediaListEntry[]>();
  for (const status of STATUS_ORDER) byStatus.set(status, []);

  for (const group of data?.collection.lists ?? []) {
    for (const entry of group.entries) {
      const bucket = byStatus.get(entry.status) ?? [];
      if (!bucket.some((e) => e.id === entry.id)) bucket.push(entry);
      byStatus.set(entry.status, bucket);
    }
  }

  for (const [status, entries] of byStatus) {
    entries.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    byStatus.set(status, entries);
  }

  const all = STATUS_ORDER.flatMap((s) => byStatus.get(s) ?? []);
  const byMediaId = new Map(all.map((e) => [e.mediaId, e]));
  return { byStatus, all, byMediaId };
}

function assertIndexEquivalent(
  actual: DerivedListIndex,
  expected: DerivedListIndex,
) {
  assert.deepEqual([...actual.byStatus.keys()], [...expected.byStatus.keys()]);
  for (const [status, expectedEntries] of expected.byStatus) {
    assert.deepEqual(actual.byStatus.get(status), expectedEntries);
  }
  assert.deepEqual(actual.all, expected.all);
  assert.deepEqual(
    [...actual.byMediaId.entries()],
    [...expected.byMediaId.entries()],
  );
}

test("deriveListIndex returns shared empty index for undefined data", () => {
  const first = deriveListIndex(undefined);
  const second = deriveListIndex(undefined);
  const expected = legacyDeriveListIndex(undefined);

  assertIndexEquivalent(first, expected);
  assert.strictEqual(first, second);
  assert.strictEqual(first.byStatus, second.byStatus);
  assert.strictEqual(first.all, second.all);
  assert.strictEqual(first.byMediaId, second.byMediaId);
});

test("deriveListIndex matches legacy output for empty lists", () => {
  const data = makeData([]);
  assertIndexEquivalent(deriveListIndex(data), legacyDeriveListIndex(data));
});

test("deriveListIndex matches legacy output for custom-list duplicates, null updatedAt, and tie-breaking", () => {
  const firstOccurrence = makeEntry(10, 100, "CURRENT", 500, 3);
  const duplicateInCustomList = makeEntry(10, 100, "CURRENT", 999, 9);
  const tieA = makeEntry(11, 101, "CURRENT", 500, 1);
  const tieB = makeEntry(12, 102, "CURRENT", 500, 2);
  const nullUpdatedA = makeEntry(13, 103, "PLANNING", null, 0);
  const nullUpdatedB = makeEntry(14, 104, "PLANNING", 0, 0);
  const completed = makeEntry(15, 105, "COMPLETED", 1000, 12);
  const repeating = makeEntry(16, 106, "REPEATING", 800, 4);

  const data = makeData([
    {
      name: "Watching",
      isCustomList: false,
      isSplitCompletedList: false,
      entries: [tieA, firstOccurrence, tieB],
    },
    {
      name: "Favorites",
      isCustomList: true,
      isSplitCompletedList: false,
      entries: [duplicateInCustomList, completed, repeating],
    },
    {
      name: "Planning",
      isCustomList: false,
      isSplitCompletedList: false,
      entries: [nullUpdatedA, nullUpdatedB],
    },
  ]);

  const actual = deriveListIndex(data);
  const expected = legacyDeriveListIndex(data);
  assertIndexEquivalent(actual, expected);

  // First occurrence is kept when duplicated across custom lists.
  assert.strictEqual(actual.byMediaId.get(100), firstOccurrence);
  assert.strictEqual(actual.byMediaId.get(100)?.progress, 3);
});

test("deriveListIndex preserves fallback bucket creation for non-standard statuses", () => {
  const nonStandardStatus = "CUSTOM_STATUS" as MediaListStatus;
  const customA = makeEntry(20, 200, nonStandardStatus, 100);
  const customDup = makeEntry(20, 200, nonStandardStatus, 999);
  const customB = makeEntry(21, 201, nonStandardStatus, 300);
  const normal = makeEntry(22, 202, "CURRENT", 200);

  const data = makeData([
    {
      name: "Mixed",
      isCustomList: true,
      isSplitCompletedList: false,
      entries: [customA, normal, customDup, customB],
    },
  ]);

  const actual = deriveListIndex(data);
  const expected = legacyDeriveListIndex(data);
  assertIndexEquivalent(actual, expected);
  assert.deepEqual(actual.byStatus.get(nonStandardStatus), [customB, customA]);
});

test("deriveListIndex caches by AnimeListsData reference across 20 callers and derives only once", () => {
  let listReads = 0;
  const lists: MediaListGroup[] = [
    {
      name: "Watching",
      isCustomList: false,
      isSplitCompletedList: false,
      entries: [
        makeEntry(1, 10, "CURRENT", 200, 5),
        makeEntry(2, 20, "PLANNING", 100, 0),
      ],
    },
  ];

  const data: AnimeListsData = {
    collection: {
      user: { id: 1, name: "tester", avatar: { large: null, medium: null } },
      get lists() {
        listReads += 1;
        return lists;
      },
    },
    fromCache: false,
    cachedAt: null,
  };

  const first = deriveListIndex(data);
  for (let i = 0; i < 19; i++) {
    const next = deriveListIndex(data);
    assert.strictEqual(next, first);
    assert.strictEqual(next.byStatus, first.byStatus);
    assert.strictEqual(next.all, first.all);
    assert.strictEqual(next.byMediaId, first.byMediaId);
  }

  assert.strictEqual(listReads, 1);
});

test("deriveListIndex reflects optimistic save and delete updates on new AnimeListsData references", () => {
  const entryA = makeEntry(1, 10, "CURRENT", 100, 4);
  const entryB = makeEntry(2, 20, "PLANNING", 50, 0);
  const initial = makeData([
    {
      name: "Watching",
      isCustomList: false,
      isSplitCompletedList: false,
      entries: [entryA],
    },
    {
      name: "Planning",
      isCustomList: false,
      isSplitCompletedList: false,
      entries: [entryB],
    },
  ]);

  const index1 = deriveListIndex(initial);
  assert.strictEqual(index1.byMediaId.get(10)?.progress, 4);
  assert.strictEqual(index1.all.length, 2);

  // Optimistic save produces a new AnimeListsData reference (as in patchCollectionEntry).
  const afterSave: AnimeListsData = {
    ...initial,
    collection: {
      ...initial.collection,
      lists: initial.collection.lists.map((group) => ({
        ...group,
        entries: group.entries.map((e) =>
          e.id === 1 ? { ...e, progress: 5, updatedAt: 200 } : e,
        ),
      })),
    },
    fromCache: false,
  };

  const index2 = deriveListIndex(afterSave);
  assert.notStrictEqual(index2, index1);
  assert.strictEqual(index2.byMediaId.get(10)?.progress, 5);
  assert.strictEqual(index2.byStatus.get("CURRENT")?.[0]?.progress, 5);

  // Optimistic delete produces a new AnimeListsData reference (as in removeCollectionEntry).
  const afterDelete: AnimeListsData = {
    ...afterSave,
    collection: {
      ...afterSave.collection,
      lists: afterSave.collection.lists.map((group) => ({
        ...group,
        entries: group.entries.filter((e) => e.id !== 2),
      })),
    },
    fromCache: false,
  };

  const index3 = deriveListIndex(afterDelete);
  assert.notStrictEqual(index3, index2);
  assert.strictEqual(index3.all.length, 1);
  assert.strictEqual(index3.byMediaId.has(20), false);
  assert.strictEqual(index3.byStatus.get("PLANNING")?.length, 0);
});
