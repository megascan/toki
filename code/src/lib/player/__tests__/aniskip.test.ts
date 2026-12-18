import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pickSegments, useSkipTimes, type SkipTime } from "@/lib/player/aniskip";

function wrapper() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
}

describe("aniskip", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe("pickSegments", () => {
    it("filters out submissions whose episodeLength drifts more than 20s and prefers closest match", () => {
      const times: SkipTime[] = [
        { type: "op", start: 60, end: 150, episodeLength: 1465 }, // drift 25 > 20 -> ignored
        { type: "op", start: 90, end: 180, episodeLength: 1445 }, // drift 5 -> best
        { type: "op", start: 85, end: 175, episodeLength: 0 }, // unknown -> drift 20 -> loses to drift 5
        { type: "ed", start: 1300, end: 1390, episodeLength: 1440 }, // drift 0
      ];
      const segments = pickSegments(times, 1440);
      expect(segments).toEqual([
        { id: "intro:90", kind: "intro", start: 90, end: 180 },
        { id: "credits:1300", kind: "credits", start: 1300, end: 1390 },
      ]);
    });

    it("prefers plain op/ed over mixed-op/mixed-ed on drift ties", () => {
      const times: SkipTime[] = [
        { type: "mixed-op", start: 50, end: 140, episodeLength: 1440 },
        { type: "op", start: 60, end: 150, episodeLength: 1440 },
        { type: "ed", start: 1310, end: 1400, episodeLength: 1440 },
        { type: "mixed-ed", start: 1300, end: 1390, episodeLength: 1440 },
      ];
      const segments = pickSegments(times, 1440);
      expect(segments.map((s) => s.start)).toEqual([60, 1310]);
    });

    it("clamps segment bounds to [0, duration], drops <= 1s segments, and handles invalid duration", () => {
      expect(pickSegments([{ type: "op", start: 10, end: 90, episodeLength: 0 }], 0)).toEqual([]);
      expect(pickSegments([{ type: "op", start: 10, end: 90, episodeLength: 0 }], Number.NaN)).toEqual([]);

      const segments = pickSegments(
        [
          { type: "recap", start: -5, end: 40, episodeLength: 1440 },
          { type: "op", start: 100, end: 100.8, episodeLength: 1440 }, // <= 1s -> dropped
          { type: "ed", start: 1400, end: 1490, episodeLength: 1440 }, // clamped to 1440
        ],
        1440,
      );
      expect(segments).toEqual([
        { id: "recap:-5", kind: "recap", start: 0, end: 40 },
        { id: "credits:1400", kind: "credits", start: 1400, end: 1440 },
      ]);
    });
  });

  describe("useSkipTimes", () => {
    it("fetches and maps AniSkip results and returns empty array on 404", async () => {
      const fetchMock = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              found: true,
              results: [
                {
                  skipType: "op",
                  skipId: "abc",
                  episodeLength: 1420,
                  interval: { startTime: 82, endTime: 172 },
                },
              ],
            }),
            { status: 200 },
          ),
        )
        .mockResolvedValueOnce(new Response("Not Found", { status: 404 }));
      vi.stubGlobal("fetch", fetchMock);

      const { result } = renderHook(() => useSkipTimes(5114, 1), { wrapper: wrapper() });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(result.current.data).toEqual([{ type: "op", start: 82, end: 172, episodeLength: 1420 }]);

      const { result: notFound } = renderHook(() => useSkipTimes(5114, 2), { wrapper: wrapper() });
      await waitFor(() => expect(notFound.current.isSuccess).toBe(true));
      expect(notFound.current.data).toEqual([]);
    });

    it("does not query when malId or episode is missing", () => {
      const fetchMock = vi.fn<typeof fetch>();
      vi.stubGlobal("fetch", fetchMock);

      renderHook(() => useSkipTimes(null, 1), { wrapper: wrapper() });
      renderHook(() => useSkipTimes(5114, 0), { wrapper: wrapper() });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
