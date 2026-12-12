import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AniListError, anilistRequest } from "@/lib/anilist/client";

function mockResponse(body: string, init: ResponseInit = {}): Response {
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "application/json", ...(init.headers ?? {}) },
    ...init,
  });
}

describe("anilistRequest", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-01T12:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("sends GraphQL query with Authorization header only when accessToken is provided", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(mockResponse(JSON.stringify({ data: { ok: 1 } })))
      .mockResolvedValueOnce(mockResponse(JSON.stringify({ data: { ok: 2 } })));
    vi.stubGlobal("fetch", fetchMock);

    const res1 = await anilistRequest<{ ok: number }>("query { ok }", { id: 42 }, "secret-token");
    expect(res1).toEqual({ ok: 1 });
    const firstHeaders = fetchMock.mock.calls[0]?.[1]?.headers as Record<string, string>;
    expect(firstHeaders.Authorization).toBe("Bearer secret-token");

    const res2 = await anilistRequest<{ ok: number }>("query { ok }", undefined, null);
    expect(res2).toEqual({ ok: 2 });
    const secondHeaders = fetchMock.mock.calls[1]?.[1]?.headers as Record<string, string>;
    expect(secondHeaders.Authorization).toBeUndefined();
  });

  it("waits Retry-After seconds on 429 and retries once", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(mockResponse("", { status: 429, headers: { "Retry-After": "3" } }))
      .mockResolvedValueOnce(mockResponse(JSON.stringify({ data: { viewer: { id: 7 } } })));
    vi.stubGlobal("fetch", fetchMock);

    const pending = anilistRequest<{ viewer: { id: number } }>("query { Viewer { id } }", undefined, "tok");

    await vi.advanceTimersByTimeAsync(2999);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ viewer: { id: 7 } });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("parses X-RateLimit-Reset unix timestamp and clamps wait to [1s, 60s]", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const fetchMock = vi
      .fn<typeof fetch>()
      // 120s in the future -> capped to 60s
      .mockResolvedValueOnce(mockResponse("", { status: 429, headers: { "X-RateLimit-Reset": String(nowSec + 120) } }))
      .mockResolvedValueOnce(mockResponse(JSON.stringify({ data: { ok: "capped" } })))
      // Past timestamp -> clamped to 1s
      .mockResolvedValueOnce(mockResponse("", { status: 429, headers: { "X-RateLimit-Reset": String(nowSec - 10) } }))
      .mockResolvedValueOnce(mockResponse(JSON.stringify({ data: { ok: "min" } })));
    vi.stubGlobal("fetch", fetchMock);

    const p1 = anilistRequest<{ ok: string }>("q1", undefined, null);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(p1).resolves.toEqual({ ok: "capped" });

    const p2 = anilistRequest<{ ok: string }>("q2", undefined, null);
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    await expect(p2).resolves.toEqual({ ok: "min" });
  });

  it("defaults to 5s wait when 429 has no valid Retry-After header and throws on second 429", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(mockResponse("", { status: 429, headers: { "Retry-After": "not-a-number" } }))
      .mockResolvedValueOnce(mockResponse("", { status: 429, headers: { "Retry-After": "9" } }));
    vi.stubGlobal("fetch", fetchMock);

    const pending = anilistRequest("q", undefined, null);
    const rejection = expect(pending).rejects.toMatchObject({
      name: "AniListError",
      status: 429,
      retryAfterSeconds: 9,
    });

    await vi.advanceTimersByTimeAsync(4999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await rejection;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("throws AniListError on invalid or empty JSON responses", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(mockResponse("<html>bad gateway</html>", { status: 200 }))
      .mockResolvedValueOnce(mockResponse("", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(anilistRequest("q", undefined, null)).rejects.toThrow(
      new AniListError("AniList returned invalid JSON", 200),
    );
    await expect(anilistRequest("q", undefined, null)).rejects.toThrow(
      new AniListError("AniList returned invalid JSON", 200),
    );
  });

  it("handles HTTP errors with and without GraphQL error payloads", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        mockResponse(JSON.stringify({ errors: [{ message: "Invalid token" }, { message: "Expired" }] }), {
          status: 401,
        }),
      )
      .mockResolvedValueOnce(mockResponse("Internal Server Error", { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(anilistRequest("q", undefined, "bad")).rejects.toMatchObject({
      status: 401,
      message: "AniList HTTP 401: Invalid token; Expired",
    });
    await expect(anilistRequest("q", undefined, null)).rejects.toMatchObject({
      status: 500,
      message: "AniList HTTP 500",
    });
  });

  it("handles GraphQL errors array and missing data field on 200 responses", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        mockResponse(
          JSON.stringify({
            data: null,
            errors: [{ message: "Not Found", status: 404 }, { message: "Missing media" }],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(mockResponse(JSON.stringify({}), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(anilistRequest("q", undefined, null)).rejects.toMatchObject({
      status: 404,
      message: "Not Found; Missing media",
    });
    await expect(anilistRequest("q", undefined, null)).rejects.toMatchObject({
      status: 200,
      message: "AniList returned no data",
    });
  });
});
