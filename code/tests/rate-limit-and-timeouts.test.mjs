import assert from "node:assert/strict";
import { describe, it, beforeEach, afterEach } from "node:test";
import {
  AniListError,
  AniListRateLimitCoordinator,
  anilistRequest,
  parseRetryAfterMs,
  resetAniListCoordinator,
  shouldRetryQuery,
} from "../src/lib/anilist/client.ts";
import { fetchMediaSummaries } from "../src/lib/anilist/api.ts";
import { cancelUpload, resetUpload, startUpload } from "../src/lib/list-transfer.ts";
import {
  RemoteTimeoutError,
  RemoteUnpairedError,
  claimHostProfile,
  fetchHostProfiles,
  fetchRemoteSession,
  remoteInvoke,
} from "../src/lib/remote.ts";

const originalFetch = globalThis.fetch;
const originalLocalStorage = globalThis.localStorage;

function installMockLocalStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
    key: (i) => [...store.keys()][i] ?? null,
    get length() {
      return store.size;
    },
  };
  return store;
}

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function makeMedia(id) {
  return {
    id,
    idMal: id + 1000,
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
    siteUrl: `https://anilist.co/anime/${id}`,
    bannerImage: null,
    title: { romaji: `Show ${id}`, english: `Show ${id}`, native: null, userPreferred: `Show ${id}` },
    synonyms: null,
    coverImage: { large: null, medium: null, color: null },
    nextAiringEpisode: null,
  };
}

function makeEntry(mediaId) {
  return {
    id: mediaId,
    mediaId,
    status: "COMPLETED",
    score: 8.5,
    progress: 12,
    repeat: 0,
    notes: null,
    updatedAt: 0,
    startedAt: { year: null, month: null, day: null },
    completedAt: { year: null, month: null, day: null },
    media: makeMedia(mediaId),
  };
}

beforeEach(() => {
  resetAniListCoordinator();
  resetUpload();
  installMockLocalStorage({ "toki:remote:key": "paired-test-key-123456" });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  globalThis.localStorage = originalLocalStorage;
  resetAniListCoordinator();
  resetUpload();
});

describe("parseRetryAfterMs", () => {
  it("parses numeric delay-seconds, RFC 7231 HTTP-date, and X-RateLimit-Reset", () => {
    const now = Date.UTC(2026, 0, 1, 0, 0, 0);
    assert.equal(parseRetryAfterMs("12", null, now), 12_000);
    assert.equal(parseRetryAfterMs("1.5", null, now), 1_500);
    // RFC 7231 HTTP-date 30 seconds in the future
    assert.equal(parseRetryAfterMs("Thu, 01 Jan 2026 00:00:30 GMT", null, now), 30_000);
    // Past HTTP-date clamps to 0
    assert.equal(parseRetryAfterMs("Wed, 31 Dec 2025 23:59:00 GMT", null, now), 0);
    // X-RateLimit-Reset Unix timestamp fallback
    assert.equal(parseRetryAfterMs(null, String(Math.floor(now / 1000) + 45), now), 45_000);
    // Unparseable returns null
    assert.equal(parseRetryAfterMs("garbage", null, now), null);
  });
});

describe("AniList client timeouts, coordinator, and retries", () => {
  it("aborts stalled fetch calls within the configured timeout", async () => {
    let aborted = false;
    globalThis.fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        });
      });

    const start = Date.now();
    await assert.rejects(
      () => anilistRequest("{ Viewer { id } }", undefined, "tok", { timeoutMs: 60 }),
      (err) => {
        assert.ok(err instanceof AniListError);
        assert.equal(err.isTimeout, true);
        assert.equal(err.status, 408);
        assert.match(err.message, /timed out/i);
        return true;
      },
    );
    const elapsed = Date.now() - start;
    assert.equal(aborted, true);
    assert.ok(elapsed < 500, `expected fast timeout abort, took ${elapsed}ms`);
  });

  it("enforces concurrency cap across parallel callers", async () => {
    const coordinator = new AniListRateLimitCoordinator({ maxConcurrent: 2, jitterMs: 0 });
    let active = 0;
    let maxSeen = 0;

    globalThis.fetch = async () => {
      active += 1;
      maxSeen = Math.max(maxSeen, active);
      await new Promise((r) => setTimeout(r, 30));
      active -= 1;
      return jsonResponse({ data: { ok: true } });
    };

    const results = await Promise.all(
      Array.from({ length: 6 }, () => anilistRequest("{ ok }", undefined, null, { coordinator })),
    );
    assert.equal(results.length, 6);
    assert.equal(maxSeen, 2);
  });

  it("pauses concurrent callers behind a shared 429 cooldown gate (numeric and HTTP-date Retry-After)", async () => {
    const coordinator = new AniListRateLimitCoordinator({
      maxConcurrent: 2,
      jitterMs: 25,
      baseBackoffMs: 20,
      random: () => 0.5,
    });
    const callTimes = [];
    let callCount = 0;

    globalThis.fetch = async () => {
      callCount += 1;
      callTimes.push(Date.now());
      if (callCount === 1) {
        // RFC 7231 HTTP-date ~1s in the future (or numeric)
        return new Response("Too Many Requests", {
          status: 429,
          headers: { "Retry-After": "0.15" },
        });
      }
      return jsonResponse({ data: { n: callCount } });
    };

    const p1 = anilistRequest("{ a }", undefined, null, { coordinator });
    // Let p1 hit 429 and register the shared cooldown gate
    await new Promise((r) => setTimeout(r, 20));
    const tBeforeSecond = Date.now();
    const p2 = anilistRequest("{ b }", undefined, null, { coordinator });

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.ok(r1 && r2);
    // Both the retry of p1 and p2 must wait for the shared cooldown + jitter
    const waited = callTimes[1] - callTimes[0];
    assert.ok(waited >= 120, `expected callers to wait for shared cooldown, waited ${waited}ms`);
    assert.ok(callTimes[1] >= tBeforeSecond, "second call should occur after p2 started");

    // Also verify RFC 7231 HTTP-date Retry-After end-to-end
    coordinator.reset();
    let dateCalls = 0;
    const dateStart = Date.now();
    globalThis.fetch = async () => {
      dateCalls += 1;
      if (dateCalls === 1) {
        return new Response("Too Many Requests", {
          status: 429,
          headers: { "Retry-After": new Date(Date.now() + 1000).toUTCString() },
        });
      }
      return jsonResponse({ data: { ok: true } });
    };
    const dateRes = await anilistRequest("{ c }", undefined, null, { coordinator });
    assert.deepEqual(dateRes, { ok: true });
    assert.equal(dateCalls, 2);
    assert.ok(Date.now() - dateStart >= 400, "expected HTTP-date Retry-After wait");
  });

  it("retries transient 500/502/503/504 and network errors with backoff, but never retries 401/403/404", async () => {
    const coordinator = new AniListRateLimitCoordinator({
      jitterMs: 5,
      baseBackoffMs: 10,
      maxBackoffMs: 40,
      random: () => 0.5,
    });

    for (const status of [500, 502, 503, 504]) {
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts += 1;
        if (attempts < 3) {
          return new Response("upstream error", { status });
        }
        return jsonResponse({ data: { ok: status } });
      };
      const res = await anilistRequest("{ ok }", undefined, null, { coordinator });
      assert.deepEqual(res, { ok: status });
      assert.equal(attempts, 3);
    }

    // Transient network error
    let netAttempts = 0;
    globalThis.fetch = async () => {
      netAttempts += 1;
      if (netAttempts === 1) throw new TypeError("Failed to fetch");
      return jsonResponse({ data: { recovered: true } });
    };
    assert.deepEqual(await anilistRequest("{ ok }", undefined, null, { coordinator }), { recovered: true });
    assert.equal(netAttempts, 2);

    // Non-retryable 401, 403, 404
    for (const status of [401, 403, 404]) {
      let attempts = 0;
      globalThis.fetch = async () => {
        attempts += 1;
        return jsonResponse({ errors: [{ message: `HTTP ${status}` }] }, status);
      };
      await assert.rejects(
        () => anilistRequest("{ ok }", undefined, "tok", { coordinator }),
        (err) => err instanceof AniListError && err.status === status,
      );
      assert.equal(attempts, 1, `status ${status} must not be retried`);
    }
  });
});

describe("shouldRetryQuery (TanStack Query policy)", () => {
  it("does not retry 400, 401, 403, 404, 408, 429, 5xx AniListErrors or AbortError", () => {
    for (const status of [400, 401, 403, 404, 408, 429, 500, 502, 503, 504]) {
      assert.equal(shouldRetryQuery(0, new AniListError("err", status)), false, `status ${status}`);
    }
    assert.equal(shouldRetryQuery(0, new DOMException("Aborted", "AbortError")), false);
    assert.equal(shouldRetryQuery(0, new RemoteUnpairedError()), false);
    assert.equal(shouldRetryQuery(0, new Error("generic")), true);
    assert.equal(shouldRetryQuery(2, new Error("generic")), false);
  });
});

describe("fetchMediaSummaries partial result preservation", () => {
  it("preserves completed chunks when a subsequent chunk fails", async () => {
    const coordinator = new AniListRateLimitCoordinator({ baseBackoffMs: 5, jitterMs: 0 });
    const ids = Array.from({ length: 75 }, (_, i) => i + 1); // 2 chunks: 50 + 25
    let chunkCalls = 0;
    globalThis.fetch = async () => {
      chunkCalls += 1;
      if (chunkCalls === 1) {
        return jsonResponse({ data: { Page: { media: [makeMedia(1), makeMedia(2)] } } });
      }
      return jsonResponse({ errors: [{ message: "Bad chunk" }] }, 400);
    };

    const result = await fetchMediaSummaries(ids, "anilist", { coordinator, maxAttempts: 1 });
    assert.equal(result.length, 2);
    assert.deepEqual(
      result.map((m) => m.id),
      [1, 2],
    );
  });
});

describe("Bulk upload pacing and immediate cancellation", () => {
  it("adapts bulk spacing to 30 req/min degraded vs 90 req/min normal limits", () => {
    const coordinator = new AniListRateLimitCoordinator();
    coordinator.observeResponse(new Response("{}", { headers: { "X-RateLimit-Limit": "90" } }));
    const normalSpacing = coordinator.computeBulkSpacingMs();
    assert.ok(normalSpacing >= 650 && normalSpacing <= 750, `normal spacing ${normalSpacing}ms`);

    coordinator.observeResponse(new Response("{}", { headers: { "X-RateLimit-Limit": "30" } }));
    const degradedSpacing = coordinator.computeBulkSpacingMs();
    assert.ok(degradedSpacing >= 2000 && degradedSpacing <= 2300, `degraded spacing ${degradedSpacing}ms`);
  });

  it("cancels immediately during a 429 cooldown wait and transitions to cancelled", async () => {
    const coordinator = new AniListRateLimitCoordinator({ jitterMs: 0 });
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      if (calls === 1) {
        // Initial fetchAnimeListCollection
        return jsonResponse({ data: { MediaListCollection: { lists: [] } } });
      }
      // First upload item hits a 60s 429 rate limit
      return new Response("Too Many Requests", {
        status: 429,
        headers: { "Retry-After": "60" },
      });
    };

    const start = Date.now();
    const uploadPromise = startUpload({
      token: "tok",
      userId: 1,
      entries: [makeEntry(10), makeEntry(20)],
      replace: true,
      requestOptions: { coordinator },
    });

    // Wait briefly until upload is sleeping inside the 60s cooldown gate, then cancel
    await new Promise((r) => setTimeout(r, 40));
    cancelUpload();

    const finalState = await uploadPromise;
    const elapsed = Date.now() - start;
    assert.equal(finalState.status, "cancelled");
    assert.equal(finalState.failed.length, 0);
    assert.ok(elapsed < 1000, `expected immediate cancellation (<1s), took ${elapsed}ms`);
  });

  it("recovers from transient 429 and 502 responses without failing items", async () => {
    const coordinator = new AniListRateLimitCoordinator({ baseBackoffMs: 10, jitterMs: 0 });
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({ data: { MediaListCollection: { lists: [] } } });
      }
      if (calls === 2) {
        return new Response("Too Many Requests", {
          status: 429,
          headers: { "Retry-After": "0.05", "X-RateLimit-Limit": "90", "X-RateLimit-Remaining": "0" },
        });
      }
      if (calls === 3) {
        return new Response("Bad Gateway", { status: 502 });
      }
      return jsonResponse({ data: { SaveMediaListEntry: { id: 99 } } });
    };

    const result = await startUpload({
      token: "tok",
      userId: 1,
      entries: [makeEntry(10)],
      replace: true,
      requestOptions: { coordinator },
    });
    assert.equal(result.status, "done");
    assert.equal(result.added, 1);
    assert.equal(result.failed.length, 0);
  });
});

describe("remote.ts timeouts and strict JSON validation", () => {
  it("aborts stalled LAN requests with RemoteTimeoutError within timeoutMs", async () => {
    let aborted = false;
    globalThis.fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        });
      });

    const start = Date.now();
    await assert.rejects(
      () => fetchRemoteSession({ timeoutMs: 60 }),
      (err) => err instanceof RemoteTimeoutError,
    );
    assert.equal(aborted, true);
    assert.ok(Date.now() - start < 500);

    await assert.rejects(
      () => fetchHostProfiles({ timeoutMs: 60 }),
      (err) => err instanceof RemoteTimeoutError,
    );
  });

  it("throws an explicit error on non-JSON HTTP 200 responses instead of returning null", async () => {
    globalThis.fetch = async () => new Response("<html><body>Not JSON</body></html>", { status: 200 });
    await assert.rejects(() => fetchRemoteSession(), /invalid response \(expected JSON\)/i);
    await assert.rejects(() => fetchHostProfiles(), /invalid response \(expected JSON\)/i);

    // Empty HTTP 200 body also rejected
    globalThis.fetch = async () => new Response("", { status: 200 });
    await assert.rejects(() => remoteInvoke("maps_get", { key: "k" }), /invalid response \(expected JSON\)/i);

    // Valid JSON null ("null") is still accepted
    globalThis.fetch = async () => new Response("null", { status: 200 });
    assert.equal(await remoteInvoke("maps_get", { key: "k" }), null);
  });

  it("surfaces HTTP 429 retry guidance from /api/claim", async () => {
    globalThis.fetch = async () =>
      jsonResponse(
        { error: "AniList is rate-limiting sign-in checks. Try again in 30 seconds.", retryAfterSeconds: 30 },
        429,
        { "Retry-After": "30" },
      );

    await assert.rejects(
      () => claimHostProfile(123, "token"),
      /rate-limiting sign-in checks.*30 seconds/i,
    );
  });
});
