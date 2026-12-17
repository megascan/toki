import { describe, expect, it, vi } from "vitest";
import { AniListError, anilistRequest } from "@/lib/anilist/client";
import { jsonResponse, setFetchMock } from "@/test/harness";

describe("anilist/client", () => {
  it("sends GraphQL payload and Authorization header only when token is provided", async () => {
    const fetchMock = setFetchMock(() => jsonResponse({ data: { ok: true } }));

    const res1 = await anilistRequest<{ ok: boolean }>("query { ok }", { id: 1 }, "tok-123");
    expect(res1).toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://graphql.anilist.co",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          "Content-Type": "application/json",
          Accept: "application/json",
          Authorization: "Bearer tok-123",
        }),
        body: JSON.stringify({ query: "query { ok }", variables: { id: 1 } }),
      }),
    );

    fetchMock.mockClear();
    await anilistRequest<{ ok: boolean }>("query { ok }", undefined, null);
    const headers = (fetchMock.mock.calls[0]?.[1]?.headers ?? {}) as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
  });

  it("retries once on 429 using integer Retry-After seconds (capped at 1–60s)", async () => {
    vi.useFakeTimers();
    const fetchMock = setFetchMock(() => jsonResponse({ data: { ok: true } }))
      .mockResolvedValueOnce(jsonResponse({}, { status: 429, headers: { "Retry-After": "12" } }))
      .mockResolvedValueOnce(jsonResponse({ data: { retried: true } }));

    const pending = anilistRequest<{ retried: boolean }>("query { retried }", undefined, null);

    await vi.advanceTimersByTimeAsync(11_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ retried: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("parses Unix timestamp X-RateLimit-Reset and clamps wait between 1s and 60s", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const nowSec = Math.floor(Date.now() / 1000);

    // 180s in the future -> capped to 60s
    const fetchMock = setFetchMock(() => jsonResponse({ data: { ok: 1 } }))
      .mockResolvedValueOnce(
        jsonResponse({}, { status: 429, headers: { "X-RateLimit-Reset": String(nowSec + 180) } }),
      )
      .mockResolvedValueOnce(jsonResponse({ data: { ok: 1 } }));

    const p1 = anilistRequest<{ ok: number }>("query { ok }", undefined, null);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(p1).resolves.toEqual({ ok: 1 });

    // 0s / past timestamp -> clamped to minimum 1s
    fetchMock.mockReset();
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({}, { status: 429, headers: { "X-RateLimit-Reset": String(nowSec - 10) } }),
      )
      .mockResolvedValueOnce(jsonResponse({ data: { ok: 2 } }));

    const p2 = anilistRequest<{ ok: number }>("query { ok }", undefined, null);
    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(p2).resolves.toEqual({ ok: 2 });
  });

  it("defaults 429 wait to 5s when Retry-After is missing or non-numeric and only retries once", async () => {
    vi.useFakeTimers();
    const fetchMock = setFetchMock(() =>
      jsonResponse({}, { status: 429, headers: { "Retry-After": "not-a-number" } }),
    );

    const pending = anilistRequest("query { ok }", undefined, null);
    const caught = pending.catch((e) => e);

    await vi.advanceTimersByTimeAsync(4_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    const err = await caught;
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(err).toBeInstanceOf(AniListError);
    expect((err as AniListError).status).toBe(429);
    expect((err as AniListError).retryAfterSeconds).toBeNull();
  });

  it("throws AniListError on invalid JSON, HTTP errors, GraphQL error arrays, and missing data", async () => {
    setFetchMock(() => new Response("<html>not json</html>", { status: 200 }));
    await expect(anilistRequest("query { ok }", undefined, null)).rejects.toMatchObject({
      name: "AniListError",
      message: "AniList returned invalid JSON",
      status: 200,
    });

    setFetchMock(() =>
      jsonResponse({ errors: [{ message: "Invalid token" }, { message: "Expired" }] }, { status: 401 }),
    );
    await expect(anilistRequest("query { ok }", undefined, "bad")).rejects.toMatchObject({
      name: "AniListError",
      message: "AniList HTTP 401: Invalid token; Expired",
      status: 401,
    });

    setFetchMock(() => new Response("gateway error", { status: 502 }));
    await expect(anilistRequest("query { ok }", undefined, null)).rejects.toMatchObject({
      name: "AniListError",
      message: "AniList HTTP 502",
      status: 502,
    });

    setFetchMock(() =>
      jsonResponse({ errors: [{ message: "Not Found", status: 404 }] }, { status: 200 }),
    );
    await expect(anilistRequest("query { ok }", undefined, null)).rejects.toMatchObject({
      name: "AniListError",
      message: "Not Found",
      status: 404,
    });

    setFetchMock(() => jsonResponse({}));
    await expect(anilistRequest("query { ok }", undefined, null)).rejects.toMatchObject({
      name: "AniListError",
      message: "AniList returned no data",
      status: 200,
    });
  });
});
