import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { anilistRequest, resetAniListScheduler } from "../src/lib/anilist/client.ts";
import { fetchMediaSummaries } from "../src/lib/anilist/api.ts";
import {
  fetchCandidates,
  fetchDeepCandidates,
  fetchGenreStandouts,
  localTasteList,
  type CandidateMedia,
} from "../src/lib/discover/fetch.ts";
import { buildTagProfile, rankCandidates, MAX_PAGES_PER_STATUS, CANDIDATES_PER_PAGE, isWithinLookback } from "../src/lib/discover/engine.ts";
import { exploreCandidates, genreShares, matchCeiling, pickExploreGenres } from "../src/lib/discover/explore.ts";
import { runScan } from "../src/lib/discover/scan.ts";
import { loadDeepDiveBatch, seriesKey } from "../src/lib/discover/deep.ts";
import { DEFAULT_PREFS, formatAllowed } from "../src/lib/prefs.ts";
import type { Media, MediaListEntry } from "../src/lib/anilist/types.ts";

const MOCK_LATENCY_MS = 150;

// Minimal localStorage polyfill
const lsMap = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => lsMap.get(k) ?? null,
  setItem: (k: string, v: string) => lsMap.set(k, String(v)),
  removeItem: (k: string) => lsMap.delete(k),
  clear: () => lsMap.clear(),
  get length() {
    return lsMap.size;
  },
  key: (i: number) => [...lsMap.keys()][i] ?? null,
};

function makeCandidate(id: number, overrides: Partial<CandidateMedia> = {}): CandidateMedia {
  const now = new Date();
  return {
    id,
    title: {
      romaji: `Bench Show ${id}`,
      english: `Bench Show ${id}`,
      native: `Bench Show ${id}`,
      userPreferred: `Bench Show ${id}`,
    },
    synonyms: [],
    coverImage: { large: null, medium: null, color: null },
    bannerImage: null,
    siteUrl: `https://anilist.co/anime/${id}`,
    status: "RELEASING",
    format: "TV",
    episodes: 12,
    averageScore: 80 + (id % 15),
    popularity: 20_000 + (id % 5) * 5_000,
    season: "SPRING",
    seasonYear: now.getFullYear(),
    startDate: { year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() },
    genres: ["Action"],
    tags: [{ name: "Mecha", rank: 88, isMediaSpoiler: false, category: "Theme" }],
    nextAiringEpisode: null,
    description: `Synopsis ${id}`,
    ...overrides,
  };
}

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify({ data }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

// Mock AniList endpoint with deterministic 150ms latency
globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
  await new Promise((r) => setTimeout(r, MOCK_LATENCY_MS));
  const body = JSON.parse(String(init?.body ?? "{}")) as {
    query: string;
    variables?: Record<string, unknown>;
  };

  if (body.query.includes("MediaByIds")) {
    const ids = (body.variables?.ids as number[]) ?? [];
    return jsonResponse({
      Page: {
        media: ids.map((id) => ({
          id,
          idMal: id,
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
          siteUrl: null,
          bannerImage: null,
          title: { romaji: `Show ${id}`, english: `Show ${id}`, native: null, userPreferred: `Show ${id}` },
          synonyms: [],
          coverImage: { large: null, medium: null, color: null },
          nextAiringEpisode: null,
        })),
      },
    });
  }

  if (body.query.includes("DiscoverTasteMedia")) {
    const ids = (body.variables?.ids as number[]) ?? [];
    return jsonResponse({
      Page: {
        media: ids.map((id) => ({
          id,
          episodes: 12,
          genres: ["Action", "Sci-Fi"],
          tags: [
            { name: "Mecha", rank: 90, isMediaSpoiler: false, category: "Theme" },
            { name: "Space", rank: 80, isMediaSpoiler: false, category: "Setting" },
          ],
          title: { romaji: `Taste ${id}`, english: `Taste ${id}`, userPreferred: `Taste ${id}` },
          description: `Taste synopsis ${id}`,
        })),
      },
    });
  }

  if (body.query.includes("DiscoverCandidates")) {
    const page = Number(body.variables?.page ?? 1);
    const status = String(body.variables?.status ?? "RELEASING");
    const base = (status === "RELEASING" ? 10_000 : 20_000) + page * 100;
    return jsonResponse({
      Page: {
        pageInfo: { hasNextPage: page < MAX_PAGES_PER_STATUS },
        media: Array.from({ length: 5 }, (_, i) =>
          makeCandidate(base + i, {
            status,
            tags: [{ name: i % 2 === 0 ? "Mecha" : "Space", rank: 85, isMediaSpoiler: false, category: "Theme" }],
          }),
        ),
      },
    });
  }

  if (body.query.includes("DiscoverGenreStandouts")) {
    const genre = String(body.variables?.genre ?? "Drama");
    const hash = [...genre].reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
    return jsonResponse({
      Page: {
        media: [
          makeCandidate(30_000 + hash, {
            genres: [genre],
            tags: [{ name: "Drama", rank: 85, isMediaSpoiler: false, category: "Theme" }],
            averageScore: 86,
          }),
        ],
      },
    });
  }

  if (body.query.includes("DeepDive")) {
    const tags = (body.variables?.tags as string[]) ?? ["Mecha"];
    const page = Number(body.variables?.page ?? 1);
    const gems = Boolean(body.variables?.popularityBelow);
    const tagHash = [...tags[0]].reduce((acc, ch) => acc + ch.charCodeAt(0), 0);
    const base = 40_000 + tagHash * 10 + page * 100 + (gems ? 50 : 0);
    return jsonResponse({
      Page: {
        pageInfo: { hasNextPage: true },
        media: Array.from({ length: 2 }, (_, i) =>
          makeCandidate(base + i, {
            title: {
              romaji: `Deep ${tags[0]} ${gems ? "Gem" : "Top"} p${page} #${i}`,
              english: `Deep ${tags[0]} ${gems ? "Gem" : "Top"} p${page} #${i}`,
              native: null,
              userPreferred: `Deep ${tags[0]} ${gems ? "Gem" : "Top"} p${page} #${i}`,
            },
            tags: [{ name: tags[0], rank: 90, isMediaSpoiler: false, category: "Theme" }],
            popularity: gems ? 12_000 : 50_000,
            averageScore: 84,
          }),
        ),
      },
    });
  }

  throw new Error(`Unhandled query in benchmark: ${body.query}`);
}) as typeof fetch;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ─── Baseline (sequential) reference implementations ────────────────────────

async function baselineFetchMediaSummaries(ids: number[]): Promise<Media[]> {
  const unique = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))];
  const out: Media[] = [];
  for (let i = 0; i < unique.length; i += 50) {
    const data = await anilistRequest<{ Page: { media: Media[] } }>(
      `query MediaByIds($ids: [Int]) { Page(perPage: 50) { media(id_in: $ids) { id } } }`,
      { ids: unique.slice(i, i + 50) },
      null,
    );
    out.push(...(data.Page.media ?? []));
  }
  return out;
}

async function baselineCollectStatus(status: "RELEASING" | "NOT_YET_RELEASED"): Promise<CandidateMedia[]> {
  const out: CandidateMedia[] = [];
  for (let page = 1; page <= MAX_PAGES_PER_STATUS; page++) {
    const data = await anilistRequest<{ Page: { pageInfo: { hasNextPage: boolean }; media: CandidateMedia[] } }>(
      `query DiscoverCandidates($page: Int, $perPage: Int, $status: MediaStatus) { Page(page: $page, perPage: $perPage) { pageInfo { hasNextPage } media(status: $status) { id } } }`,
      { page, perPage: CANDIDATES_PER_PAGE, status },
      null,
    );
    for (const item of data.Page.media ?? []) {
      if (status === "RELEASING" && !isWithinLookback(item.startDate, 90)) continue;
      out.push(item);
    }
    if (!data.Page.pageInfo.hasNextPage) break;
    await sleep(250);
  }
  return out;
}

async function baselineRunScan(entries: MediaListEntry[]) {
  // 1. Serial taste chunks
  const tasteMedia = new Map<number, { id: number; episodes: number; genres: string[]; tags: CandidateMedia["tags"]; title: CandidateMedia["title"]; description: string }>();
  const ids = [...new Set(entries.map((e) => e.mediaId))];
  for (let i = 0; i < ids.length; i += 50) {
    const data = await anilistRequest<{ Page: { media: Array<{ id: number; episodes: number; genres: string[]; tags: CandidateMedia["tags"]; title: CandidateMedia["title"]; description: string }> } }>(
      `query DiscoverTasteMedia($ids: [Int]) { Page(perPage: 50) { media(id_in: $ids) { id } } }`,
      { ids: ids.slice(i, i + 50) },
      null,
    );
    for (const m of data.Page.media ?? []) tasteMedia.set(m.id, m);
  }
  const taste = entries.map((e) => ({
    mediaId: e.mediaId,
    status: e.status,
    progress: e.progress,
    score: e.score,
    media: tasteMedia.get(e.mediaId) ?? null,
  }));
  const profile = buildTagProfile(taste, { minTagRank: 60, topN: 12 });
  // 2. Candidates after taste, with 250ms sleep per page
  const [releasing, upcoming] = await Promise.all([
    baselineCollectStatus("RELEASING"),
    baselineCollectStatus("NOT_YET_RELEASED"),
  ]);
  const byId = new Map<number, CandidateMedia>();
  for (const item of [...releasing, ...upcoming]) byId.set(item.id, item);
  const candidates = [...byId.values()].filter((m) => formatAllowed(m.format, DEFAULT_PREFS));
  // 3. Simulated taste model ranking (150ms)
  await sleep(150);
  const excludeIds = new Set(entries.map((e) => e.mediaId));
  const top = rankCandidates(candidates, profile, { minTagRank: 60, excludeIds });
  // 4. Genre standouts after ranking
  const genres = pickExploreGenres(genreShares(taste), { includeAdult: false });
  const standouts = await fetchGenreStandouts(null, genres, { includeAdult: false });
  const pool = new Map<number, CandidateMedia>();
  for (const m of [...candidates, ...standouts]) pool.set(m.id, m);
  const explore = exploreCandidates([...pool.values()], taste, {
    profile,
    minTagRank: 60,
    excludeIds: new Set([...excludeIds, ...top.map((t) => t.media.id)]),
    matchCeiling: matchCeiling(top.map((t) => t.score)),
    includeAdult: false,
  });
  return { pickIds: top.map((t) => t.media.id), exploreIds: explore.map((e) => e.media.id) };
}

async function baselineDeepDive4Steps(profile: Array<{ tagName: string; weight: number; count: number }>) {
  const tags = profile.map((t) => t.tagName);
  const shown = new Set<number>();
  const shownSeries = new Set<string>();
  const picks: Array<{ id: number; score: number }> = [];
  for (let step = 0; step < 4; step++) {
    if (step > 0) await sleep(350);
    const lane = step % 2 === 0 ? "acclaimed" : "gems";
    const tag = Math.floor(step / 2) % tags.length;
    const page = Math.floor(step / (tags.length * 2)) + 1;
    const res = await fetchDeepCandidates(null, {
      tags: [tags[tag]],
      page,
      gems: lane === "gems",
      includeAdult: false,
    });
    const ranked = rankCandidates(res.media, profile, { minTagRank: 60, excludeIds: shown, limit: 50 });
    for (const s of ranked) {
      const k = seriesKey(s.media.title);
      if (!k || shownSeries.has(k)) continue;
      shownSeries.add(k);
      shown.add(s.media.id);
      picks.push({ id: s.media.id, score: s.score });
    }
  }
  picks.sort((a, b) => b.score - a.score);
  return picks.map((p) => p.id);
}

async function measure<T>(fn: () => Promise<T>): Promise<{ ms: number; result: T }> {
  const start = performance.now();
  const result = await fn();
  return { ms: Math.round(performance.now() - start), result };
}

async function main() {
  resetAniListScheduler();

  // 1. 500-show batch (10 chunks of 50)
  const ids500 = Array.from({ length: 500 }, (_, i) => i + 1);
  const before500 = await measure(() => baselineFetchMediaSummaries(ids500));
  const after500 = await measure(() => fetchMediaSummaries(ids500));
  assert.deepEqual(
    after500.result.map((m) => m.id),
    before500.result.map((m) => m.id),
    "500-show batch output order mismatch",
  );

  // 2. Full runScan (150-show local library + 6 candidate pages + 150ms taste model + genre standouts)
  const localEntries: MediaListEntry[] = Array.from({ length: 150 }, (_, i) => ({
    id: i + 1,
    mediaId: i + 1,
    status: "COMPLETED",
    score: 8,
    progress: 12,
    progressVolumes: null,
    repeat: 0,
    notes: null,
    private: false,
    updatedAt: 0,
    startedAt: null,
    completedAt: null,
    media: makeCandidate(i + 1) as never,
  }));
  const beforeScan = await measure(() => baselineRunScan(localEntries));
  lsMap.clear();
  const afterScan = await measure(async () => {
    const rec = await runScan({
      token: null,
      userId: -99,
      localEntries,
      listedIds: new Set(localEntries.map((e) => e.mediaId)),
      rankModel: async () => {
        await sleep(150);
        return null;
      },
    });
    assert.equal(rec.status, "success");
    const saved = JSON.parse(lsMap.get("toki:discover:-99") ?? "{}") as {
      picks: Array<{ media: { id: number } }>;
      explore: Array<{ media: { id: number } }>;
    };
    return {
      pickIds: saved.picks.map((p) => p.media.id),
      exploreIds: saved.explore.map((e) => e.media.id),
    };
  });
  assert.deepEqual(afterScan.result.pickIds, beforeScan.result.pickIds, "runScan picks order mismatch");
  assert.deepEqual(afterScan.result.exploreIds, beforeScan.result.exploreIds, "runScan explore order mismatch");

  // 3. 4-step Keep digging (useDeepDive) scroll batch
  const deepProfile = [
    { tagName: "Mecha", weight: 10, count: 5 },
    { tagName: "Space", weight: 8, count: 4 },
  ];
  const beforeDeep = await measure(() => baselineDeepDive4Steps(deepProfile));
  const afterDeep = await measure(async () => {
    const res = await loadDeepDiveBatch({
      pageParam: { step: 0, exhausted: [] },
      profile: deepProfile,
      token: null,
      includeAdult: false,
      minTagRank: 60,
      prefs: DEFAULT_PREFS,
      exclude: new Set(),
      shown: new Set(),
      shownSeries: new Set(),
      listedSeries: new Set(),
    });
    return res.picks.map((p) => p.media.id);
  });
  assert.deepEqual(afterDeep.result, beforeDeep.result, "deep dive picks order mismatch");

  // Suppress unused import lint if any
  void localTasteList;
  void fetchCandidates;

  const rows = [
    {
      workflow: "500-show fetchMediaSummaries (10 chunks)",
      beforeMs: before500.ms,
      afterMs: after500.ms,
      speedup: `${(before500.ms / after500.ms).toFixed(2)}x`,
    },
    {
      workflow: "Full runScan (150 local shows + candidates + model + standouts)",
      beforeMs: beforeScan.ms,
      afterMs: afterScan.ms,
      speedup: `${(beforeScan.ms / afterScan.ms).toFixed(2)}x`,
    },
    {
      workflow: "4-step Keep digging (useDeepDive) batch",
      beforeMs: beforeDeep.ms,
      afterMs: afterDeep.ms,
      speedup: `${(beforeDeep.ms / afterDeep.ms).toFixed(2)}x`,
    },
  ];

  console.log(`\nLatency Benchmark (mocked ${MOCK_LATENCY_MS}ms AniList response time):`);
  console.table(rows);

  assert.ok(after500.ms < before500.ms * 0.5, "Expected >2x speedup on 500-show batch");
  assert.ok(afterScan.ms < beforeScan.ms * 0.7, "Expected substantial speedup on runScan");
  assert.ok(afterDeep.ms < beforeDeep.ms * 0.25, "Expected >4x speedup on 4-step Keep digging batch");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
