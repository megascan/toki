import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  anilistRequest,
  resetAniListScheduler,
  setAniListConcurrencyLimit,
} from "../src/lib/anilist/client.ts";
import { fetchMediaSummaries } from "../src/lib/anilist/api.ts";
import { collectStatus, localTasteList, type CandidateMedia } from "../src/lib/discover/fetch.ts";
import { fetchBackfillPickTitles } from "../src/lib/discover/hooks.ts";
import { runScan, type ScanPhase } from "../src/lib/discover/scan.ts";
import { loadDeepDiveBatch } from "../src/lib/discover/deep.ts";
import { DEFAULT_PREFS } from "../src/lib/prefs.ts";

// Minimal in-memory localStorage polyfill for Node
function installLocalStorage() {
  const store = new Map<string, string>();
  const ls = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, String(v));
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => {
      store.clear();
    },
    get length() {
      return store.size;
    },
    key: (i: number) => [...store.keys()][i] ?? null,
  };
  (globalThis as Record<string, unknown>).localStorage = ls;
  return ls;
}

function jsonResponse(data: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify({ data }), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function makeCandidate(id: number, overrides: Partial<CandidateMedia> = {}): CandidateMedia {
  const now = new Date();
  return {
    id,
    title: {
      romaji: `Show ${id}`,
      english: `Show ${id}`,
      native: `Show ${id}`,
      userPreferred: `Show ${id}`,
    },
    synonyms: [],
    coverImage: { large: null, medium: null, color: null },
    bannerImage: null,
    siteUrl: `https://anilist.co/anime/${id}`,
    status: "RELEASING",
    format: "TV",
    episodes: 12,
    averageScore: 82,
    popularity: 40_000,
    season: "SPRING",
    seasonYear: now.getFullYear(),
    startDate: { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() },
    genres: ["Action"],
    tags: [{ name: "Mecha", rank: 90, isMediaSpoiler: false, category: "Theme" }],
    nextAiringEpisode: null,
    description: `Description for show ${id}`,
    ...overrides,
  };
}

const originalFetch = globalThis.fetch;

beforeEach(() => {
  installLocalStorage();
  resetAniListScheduler();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetAniListScheduler();
});

describe("anilistRequest bounded concurrency and shared 429 cooldown", () => {
  it("never exceeds the configured concurrency limit", async () => {
    setAniListConcurrencyLimit(4);
    let inFlight = 0;
    let maxObserved = 0;

    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      inFlight += 1;
      maxObserved = Math.max(maxObserved, inFlight);
      await new Promise((r) => setTimeout(r, 25));
      inFlight -= 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as { variables?: { idx?: number } };
      return jsonResponse({ ok: body.variables?.idx ?? 0 });
    }) as typeof fetch;

    const results = await Promise.all(
      Array.from({ length: 12 }, (_, idx) => anilistRequest<{ ok: number }>("query { ok }", { idx }, null)),
    );

    assert.equal(maxObserved, 4, `expected max concurrency 4, got ${maxObserved}`);
    assert.deepEqual(
      results.map((r) => r.ok),
      Array.from({ length: 12 }, (_, idx) => idx),
    );
  });

  it("pauses queued sibling requests until shared HTTP 429 cooldown expires", async () => {
    setAniListConcurrencyLimit(2);
    let callCount = 0;
    let first429At = 0;
    const post429StartTimes: number[] = [];

    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      callCount += 1;
      const now = Date.now();
      const body = JSON.parse(String(init?.body ?? "{}")) as { variables?: { idx?: number } };
      if (callCount === 1) {
        first429At = now;
        return new Response("Too Many Requests", {
          status: 429,
          headers: { "Retry-After": "1" },
        });
      }
      if (first429At > 0 && callCount > 2) {
        post429StartTimes.push(now - first429At);
      }
      await new Promise((r) => setTimeout(r, 15));
      return jsonResponse({ ok: body.variables?.idx ?? 0 });
    }) as typeof fetch;

    const results = await Promise.all(
      Array.from({ length: 4 }, (_, idx) => anilistRequest<{ ok: number }>("query { ok }", { idx }, null)),
    );

    assert.deepEqual(
      results.map((r) => r.ok),
      [0, 1, 2, 3],
    );
    assert.ok(post429StartTimes.length >= 2, "expected queued siblings and retry to run after 429");
    for (const deltaMs of post429StartTimes) {
      assert.ok(deltaMs >= 900, `expected queued request to wait ~1000ms cooldown, waited ${deltaMs}ms`);
    }
  });
});

describe("concurrent 50-ID chunking", () => {
  it("fetchMediaSummaries runs chunks concurrently and preserves exact order and deduplication", async () => {
    let inFlight = 0;
    let maxObserved = 0;

    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      inFlight += 1;
      maxObserved = Math.max(maxObserved, inFlight);
      const body = JSON.parse(String(init?.body ?? "{}")) as { variables: { ids: number[] } };
      // Delay earlier chunks slightly longer to verify output still stays in chunk order
      const delay = body.variables.ids[0] === 1 ? 45 : 15;
      await new Promise((r) => setTimeout(r, delay));
      inFlight -= 1;
      return jsonResponse({
        Page: {
          media: body.variables.ids.map((id) => ({ id, title: { romaji: `Anime ${id}` } })),
        },
      });
    }) as typeof fetch;

    // 175 unique IDs + duplicates + invalid IDs -> 4 chunks (50, 50, 50, 25)
    const ids = [...Array.from({ length: 175 }, (_, i) => i + 1), 1, 2, 0, -5];
    const media = await fetchMediaSummaries(ids);

    assert.equal(maxObserved, 4, `expected 4 concurrent chunks, got ${maxObserved}`);
    assert.equal(media.length, 175);
    assert.deepEqual(
      media.map((m) => m.id),
      Array.from({ length: 175 }, (_, i) => i + 1),
    );
  });

  it("localTasteList runs 50-ID chunks concurrently and merges identical output", async () => {
    let inFlight = 0;
    let maxObserved = 0;

    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      inFlight += 1;
      maxObserved = Math.max(maxObserved, inFlight);
      const body = JSON.parse(String(init?.body ?? "{}")) as { variables: { ids: number[] } };
      await new Promise((r) => setTimeout(r, 25));
      inFlight -= 1;
      return jsonResponse({
        Page: {
          media: body.variables.ids.map((id) => ({
            id,
            episodes: 12,
            genres: ["Action"],
            tags: [{ name: "Mecha", rank: 85, isMediaSpoiler: false, category: "Theme" }],
            title: { romaji: `Local ${id}`, english: `Local ${id}`, userPreferred: `Local ${id}` },
            description: `Desc ${id}`,
          })),
        },
      });
    }) as typeof fetch;

    const entries = [
      ...Array.from({ length: 120 }, (_, i) => ({
        mediaId: i + 1,
        status: "COMPLETED",
        progress: 12,
        score: 8,
      })),
      { mediaId: 999, status: "PLANNING", progress: 0, score: 0 },
    ];

    const taste = await localTasteList(entries);

    assert.equal(maxObserved, 3, `expected 3 concurrent chunks for 120 IDs, got ${maxObserved}`);
    assert.equal(taste.length, 120);
    assert.equal(taste[0].media?.title.romaji, "Local 1");
    assert.equal(taste[119].media?.title.romaji, "Local 120");
  });

  it("fetchBackfillPickTitles runs chunks concurrently and tolerates per-chunk failures", async () => {
    let inFlight = 0;
    let maxObserved = 0;

    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      inFlight += 1;
      maxObserved = Math.max(maxObserved, inFlight);
      const body = JSON.parse(String(init?.body ?? "{}")) as { variables: { ids: number[] } };
      await new Promise((r) => setTimeout(r, 25));
      inFlight -= 1;
      // Fail the second chunk (IDs 51..100)
      if (body.variables.ids[0] === 51) {
        return new Response("Server Error", { status: 500 });
      }
      return jsonResponse({
        Page: {
          media: body.variables.ids.map((id) => ({
            id,
            format: "TV",
            title: { romaji: `Pick ${id}`, english: `Pick ${id}`, native: null, userPreferred: `Pick ${id}` },
            synonyms: [`Syn ${id}`],
          })),
        },
      });
    }) as typeof fetch;

    const ids = [...Array.from({ length: 130 }, (_, i) => i + 1), 1, 51];
    const fresh = await fetchBackfillPickTitles(ids, null);

    assert.equal(maxObserved, 3, `expected 3 concurrent chunks, got ${maxObserved}`);
    // 50 (chunk 1) + 0 (chunk 2 failed) + 30 (chunk 3) = 80
    assert.equal(fresh.size, 80);
    assert.equal(fresh.get(1)?.title.romaji, "Pick 1");
    assert.equal(fresh.has(51), false);
    assert.equal(fresh.get(130)?.title.romaji, "Pick 130");
  });
});

describe("runScan phase overlapping and error safety", () => {
  it("overlaps fetchCandidates with taste loading and fetchGenreStandouts with rankByTasteModel", async () => {
    const events: Array<{ name: string; at: number }> = [];
    const phases: ScanPhase[] = [];
    const t0 = Date.now();
    const mark = (name: string) => events.push({ name, at: Date.now() - t0 });

    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        query: string;
        variables?: Record<string, unknown>;
      };

      if (body.query.includes("DiscoverTasteMedia")) {
        mark("taste:start");
        await new Promise((r) => setTimeout(r, 80));
        mark("taste:end");
        return jsonResponse({
          Page: {
            media: [
              {
                id: 10,
                episodes: 12,
                genres: ["Action", "Sci-Fi"],
                tags: [{ name: "Mecha", rank: 95, isMediaSpoiler: false, category: "Theme" }],
                title: { romaji: "Watched Mecha", english: "Watched Mecha", userPreferred: "Watched Mecha" },
                description: "Robots in space.",
              },
            ],
          },
        });
      }

      if (body.query.includes("DiscoverCandidates")) {
        const page = Number(body.variables?.page ?? 1);
        const status = String(body.variables?.status ?? "");
        if (page === 1 && status === "RELEASING") mark("candidates:start");
        await new Promise((r) => setTimeout(r, 40));
        if (page === 1 && status === "RELEASING") mark("candidates:end");
        const baseId = status === "RELEASING" ? 1000 : 2000;
        return jsonResponse({
          Page: {
            pageInfo: { hasNextPage: false },
            media:
              page === 1
                ? [makeCandidate(baseId + 1, { status, genres: ["Action"], tags: [{ name: "Mecha", rank: 90, isMediaSpoiler: false, category: "Theme" }] })]
                : [],
          },
        });
      }

      if (body.query.includes("DiscoverGenreStandouts")) {
        mark("standouts:start");
        await new Promise((r) => setTimeout(r, 60));
        mark("standouts:end");
        const genre = String(body.variables?.genre ?? "Drama");
        return jsonResponse({
          Page: {
            media: [
              makeCandidate(3000 + genre.length, {
                genres: [genre],
                tags: [{ name: "Slice of Life", rank: 80, isMediaSpoiler: false, category: "Theme" }],
                averageScore: 86,
              }),
            ],
          },
        });
      }

      throw new Error(`Unexpected query: ${body.query}`);
    }) as typeof fetch;

    const record = await runScan({
      token: null,
      userId: -1,
      localEntries: [
        {
          id: 10,
          mediaId: 10,
          status: "COMPLETED",
          score: 9,
          progress: 12,
          progressVolumes: null,
          repeat: 0,
          notes: null,
          private: false,
          updatedAt: 0,
          startedAt: null,
          completedAt: null,
          media: makeCandidate(10) as never,
        },
      ],
      listedIds: new Set([10]),
      onPhase: (p) => phases.push(p),
      rankModel: async () => {
        mark("rankModel:start");
        await new Promise((r) => setTimeout(r, 80));
        mark("rankModel:end");
        return null;
      },
    });

    assert.equal(record.status, "success");
    assert.deepEqual(phases, ["taste", "candidates", "learning", "ranking"]);

    const first = (name: string) => events.find((e) => e.name === name)?.at ?? Infinity;
    assert.ok(
      first("candidates:start") < first("taste:end"),
      `expected fetchCandidates to start before taste finishes (${first("candidates:start")} vs ${first("taste:end")})`,
    );
    assert.ok(
      first("standouts:start") < first("rankModel:end"),
      `expected fetchGenreStandouts to start before rankByTasteModel finishes (${first("standouts:start")} vs ${first("rankModel:end")})`,
    );
  });

  it("exits cleanly on empty taste profile without unhandled rejection when candidates reject", async () => {
    let unhandled: unknown = null;
    const onUnhandled = (reason: unknown) => {
      unhandled = reason;
    };
    process.on("unhandledRejection", onUnhandled);

    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { query: string };
      if (body.query.includes("DiscoverCandidates")) {
        await new Promise((r) => setTimeout(r, 30));
        return new Response("Upstream error", { status: 500 });
      }
      return jsonResponse({ Page: { media: [] } });
    }) as typeof fetch;

    try {
      const record = await runScan({
        token: null,
        userId: -2,
        localEntries: [],
        listedIds: new Set(),
      });
      await new Promise((r) => setTimeout(r, 60));

      assert.equal(record.status, "success");
      assert.equal(record.tagsBuilt, 0);
      assert.equal(unhandled, null, `unexpected unhandledRejection: ${String(unhandled)}`);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("collectStatus and loadDeepDiveBatch without artificial sleeps", () => {
  it("collectStatus fetches pages concurrently with zero setTimeout calls, preserves order, and stops on hasNextPage=false", async () => {
    const origSetTimeout = globalThis.setTimeout;
    let setTimeoutCalls = 0;
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      setTimeoutCalls += 1;
      return origSetTimeout(...args);
    }) as typeof setTimeout;

    let inFlight = 0;
    let maxObserved = 0;
    let releasePages!: () => void;
    const allThreeStarted = new Promise<void>((resolve) => {
      releasePages = resolve;
    });

    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      inFlight += 1;
      maxObserved = Math.max(maxObserved, inFlight);
      if (inFlight === 3) releasePages();
      const body = JSON.parse(String(init?.body ?? "{}")) as { variables: { page: number } };
      const page = body.variables.page;
      await allThreeStarted;
      inFlight -= 1;
      return jsonResponse({
        Page: {
          pageInfo: { hasNextPage: page === 1 },
          media: [
            makeCandidate(page * 100 + 1),
            makeCandidate(page * 100 + 2, {
              startDate: { year: 2010, month: 1, day: 1 }, // outside lookback
            }),
          ],
        },
      });
    }) as typeof fetch;

    try {
      const items = await collectStatus(null, "RELEASING", { includeAdult: false, lookbackDays: 90 });
      assert.equal(setTimeoutCalls, 0, `expected 0 setTimeout calls in collectStatus, got ${setTimeoutCalls}`);
      assert.equal(maxObserved, 3, `expected 3 pages fetched concurrently, got ${maxObserved}`);
      // Page 1 has hasNextPage=true, page 2 has hasNextPage=false -> page 3 must be ignored
      assert.deepEqual(
        items.map((m) => m.id),
        [101, 201],
      );
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });

  it("loadDeepDiveBatch runs 4 distinct steps concurrently with zero setTimeout, deduplicates franchises, and advances cursor only through consumed steps", async () => {
    const origSetTimeout = globalThis.setTimeout;
    let setTimeoutCalls = 0;
    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      setTimeoutCalls += 1;
      return origSetTimeout(...args);
    }) as typeof setTimeout;

    const profile = [
      { tagName: "Mecha", weight: 10, count: 5 },
      { tagName: "Sci-Fi", weight: 8, count: 4 },
    ];

    let inFlight = 0;
    let maxObserved = 0;
    let releaseBatch!: () => void;
    const allFourStarted = new Promise<void>((resolve) => {
      releaseBatch = resolve;
    });
    const stepPrefixes = ["Crimson", "Azure", "Emerald", "Obsidian"];
    let callIndex = 0;

    try {
      // Scenario 1: 4 steps, each yields 4 shows -> BATCH (12) reached after step 2 (3rd step, index 2),
      // so step 3 (4th step) must NOT be consumed and cursor must advance to step = 3!
      const shown = new Set<number>();
      const shownSeries = new Set<string>();
      const res = await loadDeepDiveBatch({
        pageParam: { step: 0, exhausted: [] },
        profile,
        token: null,
        includeAdult: false,
        minTagRank: 60,
        prefs: DEFAULT_PREFS,
        exclude: new Set<number>(),
        shown,
        shownSeries,
        listedSeries: new Set(["listed franchise"]),
        fetchPage: async (_token, opts) => {
          const idx = callIndex++;
          const prefix = stepPrefixes[idx];
          inFlight += 1;
          maxObserved = Math.max(maxObserved, inFlight);
          if (inFlight === 4) releaseBatch();
          await allFourStarted;
          inFlight -= 1;

          const base = (idx + 1) * 100;
          const media: CandidateMedia[] = [
            // Continuation (should be filtered out)
            makeCandidate(base + 99, {
              title: { romaji: `${prefix} Sequel`, english: `${prefix} Sequel`, native: null, userPreferred: `${prefix} Sequel` },
              lineage: { edges: [{ relationType: "PREQUEL", node: { type: "ANIME" } }] },
            }),
            // Already listed franchise (should be filtered out)
            makeCandidate(base + 98, {
              title: { romaji: "Listed Franchise Season 1", english: "Listed Franchise Season 1", native: null, userPreferred: "Listed Franchise Season 1" },
            }),
            // Duplicate franchise in same page (earlier year should win)
            makeCandidate(base + 1, {
              title: { romaji: `${prefix} Alpha Season 2`, english: `${prefix} Alpha Season 2`, native: null, userPreferred: `${prefix} Alpha Season 2` },
              seasonYear: 2024,
            }),
            makeCandidate(base + 2, {
              title: { romaji: `${prefix} Alpha`, english: `${prefix} Alpha`, native: null, userPreferred: `${prefix} Alpha` },
              seasonYear: 2020,
            }),
            makeCandidate(base + 3, {
              title: { romaji: `${prefix} Beta`, english: `${prefix} Beta`, native: null, userPreferred: `${prefix} Beta` },
            }),
            makeCandidate(base + 4, {
              title: { romaji: `${prefix} Gamma`, english: `${prefix} Gamma`, native: null, userPreferred: `${prefix} Gamma` },
            }),
            makeCandidate(base + 5, {
              title: { romaji: `${prefix} Delta`, english: `${prefix} Delta`, native: null, userPreferred: `${prefix} Delta` },
            }),
          ];
          // Mark step 0 (Mecha acclaimed) as exhausted
          const hasNextPage = !(opts.tags[0] === "Mecha" && !opts.gems);
          return { media, hasNextPage };
        },
      });

      assert.equal(setTimeoutCalls, 0, `expected 0 setTimeout calls in loadDeepDiveBatch, got ${setTimeoutCalls}`);
      assert.equal(maxObserved, 4, `expected 4 concurrent deep-dive requests, got ${maxObserved}`);
      // 3 steps consumed (4 picks each = 12 >= BATCH), 4th step unconsumed -> cursor.step === 3
      assert.equal(res.picks.length, 12);
      assert.equal(res.next?.step, 3);
      assert.deepEqual(res.next?.exhausted, ["0:acclaimed"]);
      // Verify earliest year won for Crimson Alpha franchise
      assert.ok(res.picks.some((p) => p.media.id === 102), "expected 2020 entry point (id 102) to win over 2024 (id 101)");
      assert.ok(!res.picks.some((p) => p.media.id === 101));
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });

  it("single-tag profile never fetches two pages of the same tag:lane in the same concurrent batch", async () => {
    const profile = [{ tagName: "Mecha", weight: 10, count: 5 }];
    const activeKeys = new Set<string>();
    let duplicateInFlight = false;
    const batchesObserved: string[][] = [];
    let currentBatch: string[] = [];
    const uniqueTitles = ["Solaris", "Nebula", "Vortex", "Zenith"];
    let titleIdx = 0;

    const res = await loadDeepDiveBatch({
      pageParam: { step: 0, exhausted: [] },
      profile,
      token: null,
      includeAdult: false,
      minTagRank: 60,
      prefs: DEFAULT_PREFS,
      exclude: new Set<number>(),
      shown: new Set<number>(),
      shownSeries: new Set<string>(),
      listedSeries: new Set<string>(),
      fetchPage: async (_token, opts) => {
        const key = `${opts.tags[0]}:${opts.gems ? "gems" : "acclaimed"}`;
        const title = uniqueTitles[titleIdx++];
        if (activeKeys.has(key)) duplicateInFlight = true;
        activeKeys.add(key);
        currentBatch.push(`${key}:p${opts.page}`);
        await new Promise((r) => setTimeout(r, 15));
        activeKeys.delete(key);
        if (activeKeys.size === 0) {
          batchesObserved.push(currentBatch);
          currentBatch = [];
        }
        // Exhaust acclaimed on page 1 so page 2 is only fetched for gems
        const hasNextPage = opts.gems;
        return {
          media: [
            makeCandidate(opts.page * 100 + (opts.gems ? 2 : 1), {
              title: {
                romaji: title,
                english: title,
                native: null,
                userPreferred: title,
              },
            }),
          ],
          hasNextPage,
        };
      },
    });

    assert.equal(duplicateInFlight, false, "same tag:lane was fetched concurrently in the same batch");
    assert.deepEqual(batchesObserved[0], ["Mecha:acclaimed:p1", "Mecha:gems:p1"]);
    // After batch 1 exhausted Mecha:acclaimed, batch 2 should only fetch Mecha:gems:p2, then batch 3 Mecha:gems:p3
    assert.deepEqual(batchesObserved[1], ["Mecha:gems:p2"]);
    assert.deepEqual(batchesObserved[2], ["Mecha:gems:p3"]);
    assert.equal(res.picks.length, 4);
    assert.deepEqual(res.next?.exhausted, ["0:acclaimed"]);
  });
});
