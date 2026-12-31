import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  playerResolveWithFallback,
  providerMaxFromError,
  type FallbackInput,
} from "@/lib/player/api";
import { RANKED_WAVE } from "@/lib/player/matching";

type InvokeHandler = (cmd: string, payload?: Record<string, unknown>) => Promise<unknown> | unknown;

function withMockTauri(handler: InvokeHandler) {
  const prevWindow = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    __TAURI_INTERNALS__: {
      invoke: (cmd: string, payload?: Record<string, unknown>) => Promise.resolve(handler(cmd, payload)),
    },
  };
  return () => {
    if (prevWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prevWindow;
    }
  };
}

/** Mirror of MediaPage.tsx's resolveWithAudio helper. */
async function resolveWithAudio(wantDub: boolean, input: FallbackInput) {
  try {
    return {
      resolved: await playerResolveWithFallback({
        ...input,
        dub: wantDub,
        probeMaxOnFailure: !wantDub,
      }),
      fellBackToSub: false,
    };
  } catch (e) {
    if (!wantDub) throw e;
    input.onAttempt?.("No dub found — trying sub…");
    return {
      resolved: await playerResolveWithFallback({
        ...input,
        dub: false,
        probeMaxOnFailure: true,
      }),
      fellBackToSub: true,
    };
  }
}

describe("playerResolveWithFallback deferred probing and waves", () => {
  it("reuses known ranked listing episode count on final invalid-episode failure without probing", async () => {
    const resolveCalls: Record<string, unknown>[] = [];
    const restore = withMockTauri((cmd, payload) => {
      const args = (payload?.args ?? {}) as Record<string, unknown>;
      if (cmd === "player_search") {
        return [
          {
            index: 1,
            id: "frieren-cour-1",
            title: "Frieren: Beyond Journey's End",
            kind: "TV",
            episodes: 12,
          },
        ];
      }
      if (cmd === "player_listing") {
        return { aired: { year: 2023, month: 9, day: 29 }, seasons: [], episodeCount: 12 };
      }
      if (cmd === "player_resolve") {
        resolveCalls.push(args);
        throw new Error("Episode 13 isn't on this stream listing (invalid episode).");
      }
      throw new Error(`unexpected command: ${cmd}`);
    });

    try {
      let caught: Error | null = null;
      try {
        await playerResolveWithFallback({
          primaryQuery: "Frieren Known Count",
          title: { english: "Frieren: Beyond Journey's End", episodes: 28, year: 2023, format: "TV" },
          episode: 13,
          aniCliPath: "/stub/known-count",
        });
      } catch (e) {
        caught = e instanceof Error ? e : new Error(String(e));
      }

      assert.ok(caught, "expected resolution to fail");
      assert.equal(providerMaxFromError(caught.message), 12);
      // Verify MediaPage error clamping and stripping behavior.
      const clampedEpisode = Math.min(13, providerMaxFromError(caught.message)!);
      const displayMsg = caught.message.replace(/\s*\[providerMax=\d+\]\s*$/, "");
      assert.equal(clampedEpisode, 12);
      assert.ok(!displayMsg.includes("[providerMax="));

      assert.ok(resolveCalls.length >= 1, "expected at least one speculative resolve call");
      assert.ok(
        resolveCalls.every((c) => c.probeMaxEpisode === false),
        `expected zero probeMaxEpisode=true calls when ranked episode count is known, got: ${JSON.stringify(resolveCalls)}`,
      );
    } finally {
      restore();
    }
  });

  it("defers a single probeMaxEpisode=true call until all candidates fail when episode count is unknown", async () => {
    const resolveCalls: Record<string, unknown>[] = [];
    const restore = withMockTauri((cmd, payload) => {
      const args = (payload?.args ?? {}) as Record<string, unknown>;
      if (cmd === "player_search") {
        return [
          { index: 1, id: "unknown-ep-1", title: "Unknown Count Show", kind: "TV" },
          { index: 2, id: "unknown-ep-2", title: "Unknown Count Show Alt", kind: "TV" },
        ];
      }
      if (cmd === "player_listing") {
        return { aired: { year: 2024, month: 4, day: 1 }, seasons: [] };
      }
      if (cmd === "player_resolve") {
        resolveCalls.push(args);
        if (args.probeMaxEpisode === true) {
          throw new Error(
            "Episode 15 isn't on this stream listing. Provider only has episodes 1–10 for this title. [providerMax=10]",
          );
        }
        throw new Error("Episode 15 isn't on this stream listing (invalid episode).");
      }
      throw new Error(`unexpected command: ${cmd}`);
    });

    try {
      let caught: Error | null = null;
      try {
        await playerResolveWithFallback({
          primaryQuery: "Unknown Count Show",
          title: { english: "Unknown Count Show", year: 2024, format: "TV" },
          episode: 15,
          aniCliPath: "/stub/unknown-count",
        });
      } catch (e) {
        caught = e instanceof Error ? e : new Error(String(e));
      }

      assert.ok(caught, "expected resolution to fail");
      assert.equal(providerMaxFromError(caught.message), 10);

      const probeCalls = resolveCalls.filter((c) => c.probeMaxEpisode === true);
      const speculativeCalls = resolveCalls.filter((c) => c.probeMaxEpisode === false);
      assert.equal(probeCalls.length, 1, "expected exactly 1 deferred probe call");
      assert.ok(speculativeCalls.length >= 1, "expected speculative calls first");
      assert.equal(
        resolveCalls[resolveCalls.length - 1].probeMaxEpisode,
        true,
        "deferred probe must run last after all candidates fail",
      );
    } finally {
      restore();
    }
  });

  it("skips max-episode probing on dub failure so resolveWithAudio retries sub immediately", async () => {
    const resolveCalls: Record<string, unknown>[] = [];
    const restore = withMockTauri((cmd, payload) => {
      const args = (payload?.args ?? {}) as Record<string, unknown>;
      if (cmd === "player_search") {
        return [{ index: 1, id: "dub-lag-show", title: "Dub Lag Show", kind: "TV" }];
      }
      if (cmd === "player_listing") {
        return { aired: { year: 2024, month: 1, day: 1 }, seasons: [] };
      }
      if (cmd === "player_resolve") {
        resolveCalls.push(args);
        if (args.dub === true) {
          throw new Error("Episode 13 isn't on this stream listing (invalid episode).");
        }
        return {
          url: "https://example.com/sub-ep13.m3u8",
          matchedTitle: "Dub Lag Show Episode 13",
          mpvExtraArgs: [],
          skipApplied: false,
          ok: true,
        };
      }
      throw new Error(`unexpected command: ${cmd}`);
    });

    try {
      const { resolved, fellBackToSub } = await resolveWithAudio(true, {
        primaryQuery: "Dub Lag Show",
        title: { english: "Dub Lag Show", year: 2024, format: "TV" },
        episode: 13,
        aniCliPath: "/stub/dub-lag",
      });

      assert.equal(fellBackToSub, true);
      assert.equal(resolved.url, "https://example.com/sub-ep13.m3u8");
      const dubCalls = resolveCalls.filter((c) => c.dub === true);
      const subCalls = resolveCalls.filter((c) => c.dub === false);
      assert.equal(dubCalls.length, 1, "dub attempt should fail fast in 1 call");
      assert.equal(dubCalls[0].probeMaxEpisode, false, "dub failure must not probe providerMax");
      assert.equal(subCalls.length, 1, "sub retry should resolve in 1 call");
      assert.equal(subCalls[0].probeMaxEpisode, false);
    } finally {
      restore();
    }
  });

  it("bounds blind fallback concurrency to RANKED_WAVE and stops early on exact match", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const resolveCalls: Record<string, unknown>[] = [];

    const restore = withMockTauri(async (cmd, payload) => {
      const args = (payload?.args ?? {}) as Record<string, unknown>;
      if (cmd === "player_search") {
        throw new Error("provider search unavailable");
      }
      if (cmd === "player_resolve") {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        resolveCalls.push(args);
        await new Promise((r) => setTimeout(r, 10));
        inFlight -= 1;
        if (args.selectNth === 2) {
          return {
            url: "https://example.com/exact-match.m3u8",
            matchedTitle: "Wave Bounded Anime Episode 4",
            mpvExtraArgs: [],
            skipApplied: false,
            ok: true,
          };
        }
        throw new Error("No streams found for this title/episode.");
      }
      throw new Error(`unexpected command: ${cmd}`);
    });

    try {
      const res = await playerResolveWithFallback({
        primaryQuery: "Wave Bounded Anime",
        title: {
          english: "Wave Bounded Anime",
          romaji: "Wave Bounded Romaji",
          synonyms: ["Wave Alpha", "Wave Beta", "Wave Gamma", "Wave Delta"],
        },
        episode: 4,
        aniCliPath: "/stub/blind-wave",
      });

      assert.equal(res.url, "https://example.com/exact-match.m3u8");
      assert.equal(res.usedSelectNth, 2);
      assert.ok(
        maxInFlight <= RANKED_WAVE,
        `expected max in-flight <= ${RANKED_WAVE}, got ${maxInFlight}`,
      );
      assert.equal(
        resolveCalls.length,
        RANKED_WAVE,
        `expected blind fallback to stop after wave 1 (${RANKED_WAVE} calls) instead of spawning all 18, got ${resolveCalls.length}`,
      );
      assert.ok(resolveCalls.every((c) => c.probeMaxEpisode === false));
    } finally {
      restore();
    }
  });

  it("continues past non-exact blind fallback waves until an exact match wins", async () => {
    const resolveCalls: Record<string, unknown>[] = [];
    const restore = withMockTauri(async (cmd, payload) => {
      const args = (payload?.args ?? {}) as Record<string, unknown>;
      if (cmd === "player_search") {
        throw new Error("provider search unavailable");
      }
      if (cmd === "player_resolve") {
        resolveCalls.push(args);
        if (args.query === "Starlight Journey" && args.selectNth === 1) {
          return {
            url: "https://example.com/partial.m3u8",
            matchedTitle: "Starlight Chronicles Episode 2",
            mpvExtraArgs: [],
            skipApplied: false,
            ok: true,
          };
        }
        if (args.query === "Hoshizora Tabi" && args.selectNth === 1) {
          return {
            url: "https://example.com/exact-wave2.m3u8",
            matchedTitle: "Starlight Journey Episode 2",
            mpvExtraArgs: [],
            skipApplied: false,
            ok: true,
          };
        }
        throw new Error("No results found");
      }
      throw new Error(`unexpected command: ${cmd}`);
    });

    try {
      const res = await playerResolveWithFallback({
        primaryQuery: "Starlight Journey",
        title: {
          english: "Starlight Journey",
          romaji: "Hoshizora Tabi",
          synonyms: ["Starlight Alpha", "Starlight Beta", "Starlight Gamma", "Starlight Delta"],
        },
        episode: 2,
        aniCliPath: "/stub/blind-wave-2",
      });

      assert.equal(res.url, "https://example.com/exact-wave2.m3u8");
      assert.equal(res.usedQuery, "Hoshizora Tabi");
      assert.ok(
        resolveCalls.length > RANKED_WAVE && resolveCalls.length <= RANKED_WAVE * 2,
        `expected wave 2 to run without starting wave 3 (${RANKED_WAVE + 1}..${RANKED_WAVE * 2} calls), got ${resolveCalls.length}`,
      );
    } finally {
      restore();
    }
  });
});
