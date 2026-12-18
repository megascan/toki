import { describe, expect, it } from "vitest";
import {
  deleteMediaListEntry,
  englishSynonym,
  fetchAnimeListCollection,
  fetchEntryForMedia,
  fetchMediaSummaries,
  fetchViewer,
  mediaDisplayTitle,
  mediaSummary,
  saveMediaListEntry,
} from "@/lib/anilist/api";
import { setPrefs } from "@/lib/prefs";
import { jsonResponse, makeCollection, makeEntry, makeMedia, makeViewer, setFetchMock } from "@/test/harness";

describe("anilist/api", () => {
  it("wraps viewer, list collection, entry lookup, save, and delete requests", async () => {
    const viewer = makeViewer();
    const col = makeCollection([makeEntry()]);
    const entry = makeEntry({ id: 55 });

    const fetchMock = setFetchMock(() => jsonResponse({ data: {} }))
      .mockResolvedValueOnce(jsonResponse({ data: { Viewer: viewer } }))
      .mockResolvedValueOnce(jsonResponse({ data: { MediaListCollection: col } }))
      .mockResolvedValueOnce(jsonResponse({ data: { MediaList: entry } }))
      .mockResolvedValueOnce(jsonResponse({ errors: [{ message: "Not Found", status: 404 }] }))
      .mockResolvedValueOnce(jsonResponse({ data: { SaveMediaListEntry: entry } }))
      .mockResolvedValueOnce(jsonResponse({ data: { DeleteMediaListEntry: { deleted: true } } }));

    await expect(fetchViewer("tok")).resolves.toEqual(viewer);
    await expect(fetchAnimeListCollection("tok", 42)).resolves.toEqual(col);
    await expect(fetchEntryForMedia("tok", 42, 101)).resolves.toEqual(entry);
    // fetchEntryForMedia swallows errors and returns null
    await expect(fetchEntryForMedia("tok", 42, 999)).resolves.toBeNull();
    await expect(saveMediaListEntry("tok", { mediaId: 101, progress: 5 })).resolves.toEqual(entry);
    await expect(deleteMediaListEntry("tok", 55)).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });

  it("fetchMediaSummaries deduplicates invalid/duplicate ids and chunks requests by 50 without a token", async () => {
    const ids = Array.from({ length: 65 }, (_, i) => i + 1);
    const fetchMock = setFetchMock(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body)) as { variables: { ids?: number[]; malIds?: number[] } };
      const batch = parsed.variables.ids ?? parsed.variables.malIds ?? [];
      return jsonResponse({ data: { Page: { media: batch.map((id) => makeMedia({ id })) } } });
    });

    const out = await fetchMediaSummaries([...ids, 1, 2, -5, 0, 1.5]);
    expect(out).toHaveLength(65);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const headers = (fetchMock.mock.calls[0]?.[1]?.headers ?? {}) as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
  });

  it("mediaSummary strips detail-only fields while preserving list-entry fields", () => {
    const detail = {
      ...makeMedia({ id: 7 }),
      description: "long description",
      popularity: 99999,
      coverImage: { large: "l.jpg", medium: "m.jpg", color: "#fff", extraLarge: "xl.jpg" },
    };
    const summary = mediaSummary(detail);
    expect(summary.id).toBe(7);
    expect("description" in summary).toBe(false);
    expect("extraLarge" in summary.coverImage).toBe(false);
  });

  it("englishSynonym and mediaDisplayTitle respect titleLanguage preference and English synonym fallback", () => {
    const media = makeMedia({
      title: { romaji: "Kage no Jitsuryokusha", english: null, native: "陰の実力者", userPreferred: "Kage no Jitsuryokusha" },
      synonyms: ["陰の実力者になりたくて", "Le Roi de l'Ombre", "The Eminence in Shadow: Lost Echoes"],
    });

    expect(englishSynonym(media)).toBe("The Eminence in Shadow: Lost Echoes");

    setPrefs({ titleLanguage: "english" });
    expect(mediaDisplayTitle(media)).toBe("The Eminence in Shadow: Lost Echoes");

    setPrefs({ titleLanguage: "romaji" });
    expect(mediaDisplayTitle(media)).toBe("Kage no Jitsuryokusha");

    setPrefs({ titleLanguage: "native" });
    expect(mediaDisplayTitle(media)).toBe("陰の実力者");

    setPrefs({ titleLanguage: "anilist" });
    expect(mediaDisplayTitle(media)).toBe("Kage no Jitsuryokusha");
  });
});
