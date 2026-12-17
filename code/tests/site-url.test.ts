import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { mediaSummary, sanitizeAniListUrl } from "@/lib/anilist/api";
import { openExternal } from "@/lib/anilist/auth";
import type { Media } from "@/lib/anilist/types";
import { BACKUP_FORMAT, parseImportFile } from "@/lib/list-transfer";
import {
  clearLocalList,
  getLocalEntry,
  mergeLocalEntries,
} from "@/lib/local-list";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length() {
    return this.map.size;
  }
  clear() {
    this.map.clear();
  }
  getItem(key: string) {
    return this.map.get(key) ?? null;
  }
  key(index: number) {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.map.delete(key);
  }
  setItem(key: string, value: string) {
    this.map.set(key, String(value));
  }
}

const openedUrls: string[] = [];

const storage = new MemoryStorage();
Object.defineProperty(globalThis, "localStorage", {
  value: storage,
  configurable: true,
});
Object.defineProperty(globalThis, "window", {
  value: {
    open(url: string) {
      openedUrls.push(url);
      return null;
    },
  },
  configurable: true,
});

function sampleMedia(siteUrl: string | null): Media {
  return {
    id: 1,
    idMal: 1,
    type: "ANIME",
    format: "TV",
    status: "FINISHED",
    episodes: 26,
    chapters: null,
    duration: 24,
    genres: ["Action", "Sci-Fi"],
    averageScore: 86,
    meanScore: 86,
    season: "SPRING",
    seasonYear: 1998,
    siteUrl,
    bannerImage: null,
    title: {
      romaji: "Cowboy Bebop",
      english: "Cowboy Bebop",
      native: "カウボーイビバップ",
      userPreferred: "Cowboy Bebop",
    },
    synonyms: null,
    coverImage: { large: null, medium: null, color: null },
    nextAiringEpisode: null,
  };
}

describe("sanitizeAniListUrl", () => {
  it("accepts canonical https://anilist.co URLs", () => {
    assert.equal(
      sanitizeAniListUrl("https://anilist.co/anime/1"),
      "https://anilist.co/anime/1",
    );
    assert.equal(
      sanitizeAniListUrl("  https://anilist.co/anime/1/Cowboy-Bebop  "),
      "https://anilist.co/anime/1/Cowboy-Bebop",
    );
    assert.equal(
      sanitizeAniListUrl("https://anilist.co/"),
      "https://anilist.co/",
    );
  });

  it("rejects non-AniList origins, non-HTTPS schemes, ports, credentials, and invalid inputs", () => {
    const rejected: unknown[] = [
      "http://anilist.co/anime/1",
      "https://example.invalid/toki-redirect-marker",
      "https://evil.anilist.co/anime/1",
      "https://anilist.co.evil.com/anime/1",
      "https://anilist.co:8443/anime/1",
      "https://user:pass@anilist.co/anime/1",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,<script>alert(1)</script>",
      "/anime/1",
      "",
      "   ",
      null,
      undefined,
      123,
      { href: "https://anilist.co/anime/1" },
    ];
    for (const value of rejected) {
      assert.equal(
        sanitizeAniListUrl(value),
        null,
        `expected null for ${String(value)}`,
      );
    }
  });
});

describe("mediaSummary and backup import sanitization", () => {
  beforeEach(async () => {
    storage.clear();
    openedUrls.length = 0;
    await clearLocalList(999);
  });

  it("strips untrusted siteUrl in mediaSummary and preserves valid AniList URLs", () => {
    assert.equal(
      mediaSummary(sampleMedia("https://example.invalid/toki-redirect-marker"))
        .siteUrl,
      null,
    );
    assert.equal(
      mediaSummary(sampleMedia("javascript:alert(1)")).siteUrl,
      null,
    );
    assert.equal(
      mediaSummary(sampleMedia("https://anilist.co/anime/1")).siteUrl,
      "https://anilist.co/anime/1",
    );
  });

  it("strips untrusted siteUrl from imported Toki backups and falls back to https://anilist.co/anime/<id>", async () => {
    const backup = {
      format: BACKUP_FORMAT,
      version: 1,
      exportedAt: new Date().toISOString(),
      entries: [
        {
          mediaId: 1,
          status: "CURRENT",
          score: 9,
          progress: 5,
          repeat: 0,
          notes: null,
          updatedAt: 1_700_000_000,
          startedAt: null,
          completedAt: null,
          media: sampleMedia("https://example.invalid/toki-redirect-marker"),
        },
      ],
    };
    const file = new File([JSON.stringify(backup)], "backup.json", {
      type: "application/json",
    });

    const parsed = await parseImportFile(file);
    assert.equal(parsed.entries.length, 1);
    assert.equal(parsed.entries[0].media.siteUrl, null);

    await mergeLocalEntries(999, parsed.entries, { replace: true });
    const stored = await getLocalEntry(999, 1);
    assert.ok(stored);
    assert.equal(stored.media.siteUrl, null);

    const targetUrl =
      sanitizeAniListUrl(stored.media.siteUrl) ??
      `https://anilist.co/anime/${stored.media.id}`;
    await openExternal(targetUrl);

    assert.equal(openedUrls.length, 1);
    const opened = new URL(openedUrls[0]);
    assert.equal(opened.protocol, "https:");
    assert.equal(opened.hostname, "anilist.co");
    assert.equal(opened.pathname, "/anime/1");
  });

  it("sanitizes untrusted siteUrl even when mergeLocalEntries is called directly", async () => {
    await mergeLocalEntries(
      999,
      [
        {
          id: 1,
          mediaId: 1,
          status: "PLANNING",
          score: 0,
          progress: 0,
          progressVolumes: null,
          repeat: 0,
          notes: null,
          private: false,
          updatedAt: 1_700_000_000,
          startedAt: null,
          completedAt: null,
          media: sampleMedia("https://evil.example/phish"),
        },
      ],
      { replace: true },
    );
    const stored = await getLocalEntry(999, 1);
    assert.ok(stored);
    assert.equal(stored.media.siteUrl, null);
  });

  it("preserves legitimate AniList siteUrl through backup import", async () => {
    const backup = {
      format: BACKUP_FORMAT,
      version: 1,
      exportedAt: new Date().toISOString(),
      entries: [
        {
          mediaId: 1,
          status: "COMPLETED",
          score: 10,
          progress: 26,
          repeat: 0,
          notes: null,
          updatedAt: 1_700_000_000,
          startedAt: null,
          completedAt: null,
          media: sampleMedia("https://anilist.co/anime/1/Cowboy-Bebop"),
        },
      ],
    };
    const file = new File([JSON.stringify(backup)], "backup.json", {
      type: "application/json",
    });
    const parsed = await parseImportFile(file);
    assert.equal(
      parsed.entries[0].media.siteUrl,
      "https://anilist.co/anime/1/Cowboy-Bebop",
    );
  });
});

describe("openExternal scheme guard", () => {
  beforeEach(() => {
    openedUrls.length = 0;
  });

  it("allows https and http URLs", async () => {
    await openExternal("https://anilist.co/anime/1");
    await openExternal("http://example.com/test");
    assert.deepEqual(openedUrls, [
      "https://anilist.co/anime/1",
      "http://example.com/test",
    ]);
  });

  it("blocks non-http(s) schemes and malformed URLs", async () => {
    for (const bad of [
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,hi",
      "toki://auth/callback",
      "/relative/path",
      "",
      "not a url",
    ]) {
      await openExternal(bad);
    }
    assert.deepEqual(openedUrls, []);
  });
});
