const GRAPHQL = "https://graphql.anilist.co";

export const DEFAULT_ANILIST_TIMEOUT_MS = 15_000;
export const DEFAULT_ANILIST_MAX_ATTEMPTS = 4;
export const DEFAULT_ANILIST_MAX_TOTAL_WAIT_MS = 65_000;
const DEFAULT_BASE_BACKOFF_MS = 500;
const DEFAULT_MAX_BACKOFF_MS = 15_000;
const DEFAULT_COOLDOWN_CAP_MS = 60_000;
const DEFAULT_JITTER_MS = 300;
const DEFAULT_MAX_CONCURRENT = 3;

export class AniListError extends Error {
  status: number;
  retryAfterSeconds: number | null;
  isTimeout: boolean;

  constructor(
    message: string,
    status: number,
    retryAfterSeconds: number | null = null,
    isTimeout = false,
  ) {
    super(message);
    this.name = "AniListError";
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
    this.isTimeout = isTimeout;
  }
}

export type AniListRequestMode = "interactive" | "bulk";

export type AniListRequestOptions = {
  signal?: AbortSignal;
  timeoutMs?: number;
  maxAttempts?: number;
  maxTotalWaitMs?: number;
  mode?: AniListRequestMode;
  coordinator?: AniListRateLimitCoordinator;
};

type GraphQlPayload<T> = {
  data?: T;
  errors?: Array<{ message: string; status?: number }>;
};

export function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") return reason;
  if (typeof DOMException !== "undefined") {
    return new DOMException("The operation was aborted.", "AbortError");
  }
  const err = new Error("The operation was aborted.");
  err.name = "AbortError";
  return err;
}

export function isAbortError(err: unknown): boolean {
  return (
    (typeof DOMException !== "undefined" && err instanceof DOMException && err.name === "AbortError") ||
    (err instanceof Error && err.name === "AbortError")
  );
}

/**
 * Parse `Retry-After` (numeric delay-seconds or RFC 7231 HTTP-date) with
 * fallback to `X-RateLimit-Reset` (Unix timestamp or delta seconds).
 * Returns delay in milliseconds, or null if absent/unparseable.
 */
export function parseRetryAfterMs(
  retryAfterHeader: string | null,
  rateLimitResetHeader: string | null = null,
  nowMs = Date.now(),
): number | null {
  if (retryAfterHeader) {
    const trimmed = retryAfterHeader.trim();
    if (trimmed) {
      if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const asNumber = Number(trimmed);
        if (Number.isFinite(asNumber)) {
          return Math.max(0, Math.round(asNumber * 1000));
        }
      }
      const parsedDate = Date.parse(trimmed);
      if (!Number.isNaN(parsedDate)) {
        return Math.max(0, parsedDate - nowMs);
      }
    }
  }

  if (rateLimitResetHeader) {
    const trimmed = rateLimitResetHeader.trim();
    if (trimmed) {
      if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        const asNumber = Number(trimmed);
        if (Number.isFinite(asNumber)) {
          // X-RateLimit-Reset is typically a Unix epoch timestamp in seconds.
          if (asNumber > 1_000_000_000) {
            return Math.max(0, Math.round(asNumber * 1000 - nowMs));
          }
          return Math.max(0, Math.round(asNumber * 1000));
        }
      }
      const parsedDate = Date.parse(trimmed);
      if (!Number.isNaN(parsedDate)) {
        return Math.max(0, parsedDate - nowMs);
      }
    }
  }

  return null;
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal?.reason));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function isTransientNetworkError(err: unknown): boolean {
  if (isAbortError(err)) return false;
  if (err instanceof AniListError) return false;
  return err instanceof TypeError || (err instanceof Error && /network|fetch|socket|reset|timeout|econn/i.test(err.message));
}

export type CoordinatorConfig = {
  maxConcurrent?: number;
  jitterMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  cooldownCapMs?: number;
  now?: () => number;
  random?: () => number;
};

type QueueWaiter = {
  resolve: () => void;
  reject: (err: Error) => void;
  cleanup: () => void;
};

/**
 * Shared in-process AniList rate-limit coordinator:
 * - Enforces a concurrency cap across all callers (Browse, Discover, Library, Bulk Import).
 * - Tracks X-RateLimit-Limit / X-RateLimit-Remaining / X-RateLimit-Reset headers.
 * - Pauses all callers behind a single shared cooldown gate + jitter when any call hits 429.
 * - Adapts spacing for bulk uploads to AniList's active limit (30 req/min degraded vs 90 req/min normal).
 */
export class AniListRateLimitCoordinator {
  private readonly maxConcurrent: number;
  readonly jitterMs: number;
  readonly baseBackoffMs: number;
  readonly maxBackoffMs: number;
  readonly cooldownCapMs: number;
  readonly now: () => number;
  readonly random: () => number;

  private inFlight = 0;
  private queue: QueueWaiter[] = [];
  private cooldownUntilMs = 0;
  private nextBulkSlotAtMs = 0;
  private rateLimitLimit: number | null = null;
  private rateLimitRemaining: number | null = null;
  private rateLimitResetAtMs: number | null = null;

  constructor(config: CoordinatorConfig = {}) {
    this.maxConcurrent = Math.max(1, config.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
    this.jitterMs = Math.max(0, config.jitterMs ?? DEFAULT_JITTER_MS);
    this.baseBackoffMs = Math.max(1, config.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, config.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS);
    this.cooldownCapMs = Math.max(1_000, config.cooldownCapMs ?? DEFAULT_COOLDOWN_CAP_MS);
    this.now = config.now ?? (() => Date.now());
    this.random = config.random ?? (() => Math.random());
  }

  getSnapshot() {
    return {
      inFlight: this.inFlight,
      queued: this.queue.length,
      cooldownUntilMs: this.cooldownUntilMs,
      rateLimitLimit: this.rateLimitLimit,
      rateLimitRemaining: this.rateLimitRemaining,
      rateLimitResetAtMs: this.rateLimitResetAtMs,
    };
  }

  reset() {
    this.inFlight = 0;
    this.cooldownUntilMs = 0;
    this.nextBulkSlotAtMs = 0;
    this.rateLimitLimit = null;
    this.rateLimitRemaining = null;
    this.rateLimitResetAtMs = null;
    while (this.queue.length > 0) {
      const waiter = this.queue.shift()!;
      waiter.cleanup();
      waiter.resolve();
    }
  }

  observeResponse(res: Response) {
    const now = this.now();
    const rawLimit = res.headers.get("X-RateLimit-Limit");
    if (rawLimit !== null) {
      const limit = Number(rawLimit.trim());
      if (Number.isFinite(limit) && limit > 0) {
        this.rateLimitLimit = limit;
      }
    }

    const rawRemaining = res.headers.get("X-RateLimit-Remaining");
    if (rawRemaining !== null) {
      const remaining = Number(rawRemaining.trim());
      if (Number.isFinite(remaining) && remaining >= 0) {
        this.rateLimitRemaining = remaining;
      }
    }

    const resetDelayMs = parseRetryAfterMs(null, res.headers.get("X-RateLimit-Reset"), now);
    if (resetDelayMs !== null) {
      this.rateLimitResetAtMs = now + resetDelayMs;
    }

    if (
      this.rateLimitRemaining === 0 &&
      this.rateLimitResetAtMs !== null &&
      this.rateLimitResetAtMs > now
    ) {
      const cappedUntil = Math.min(this.rateLimitResetAtMs, now + this.cooldownCapMs);
      this.cooldownUntilMs = Math.max(this.cooldownUntilMs, cappedUntil);
    }
  }

  registerRateLimit(waitMs: number): number {
    const cappedMs = Math.min(this.cooldownCapMs, Math.max(0, waitMs));
    const until = this.now() + cappedMs;
    this.cooldownUntilMs = Math.max(this.cooldownUntilMs, until);
    return cappedMs;
  }

  getCooldownRemainingMs(): number {
    return Math.max(0, this.cooldownUntilMs - this.now());
  }

  computeBulkSpacingMs(): number {
    const limit = this.rateLimitLimit ?? 90;
    // Leave a small safety margin (2 req/min) below the active window limit.
    const targetPerMinute = Math.max(1, limit - 2);
    return Math.ceil(60_000 / targetPerMinute);
  }

  computeBackoffMs(attempt: number): number {
    const exp = Math.min(this.maxBackoffMs, this.baseBackoffMs * 2 ** Math.max(0, attempt - 1));
    const jitter = Math.round(this.random() * Math.min(exp, this.jitterMs || exp));
    return exp + jitter;
  }

  private waitForSlot(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(createAbortError(signal.reason));
    }
    return new Promise((resolve, reject) => {
      const waiter: QueueWaiter = {
        resolve,
        reject,
        cleanup: () => {
          signal?.removeEventListener("abort", onAbort);
        },
      };
      const onAbort = () => {
        const idx = this.queue.indexOf(waiter);
        if (idx >= 0) this.queue.splice(idx, 1);
        waiter.cleanup();
        reject(createAbortError(signal?.reason));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(waiter);
    });
  }

  private wakeNext() {
    while (this.queue.length > 0 && this.inFlight < this.maxConcurrent) {
      const waiter = this.queue.shift()!;
      waiter.cleanup();
      waiter.resolve();
      return;
    }
  }

  async acquire(mode: AniListRequestMode, signal?: AbortSignal): Promise<() => void> {
    while (true) {
      if (signal?.aborted) {
        throw createAbortError(signal.reason);
      }

      const cooldownMs = this.getCooldownRemainingMs();
      if (cooldownMs > 0) {
        const jitter = this.jitterMs > 0 ? Math.round(this.random() * this.jitterMs) : 0;
        await sleepAbortable(cooldownMs + jitter, signal);
        continue;
      }

      if (mode === "bulk") {
        const bulkWaitMs = this.nextBulkSlotAtMs - this.now();
        if (bulkWaitMs > 0) {
          await sleepAbortable(bulkWaitMs, signal);
          continue;
        }
      } else if (
        this.rateLimitRemaining !== null &&
        this.rateLimitRemaining <= 3 &&
        this.rateLimitResetAtMs !== null &&
        this.rateLimitResetAtMs > this.now()
      ) {
        const glideMs = Math.min(
          3_000,
          Math.ceil((this.rateLimitResetAtMs - this.now()) / (this.rateLimitRemaining + 1)),
        );
        if (glideMs > 0) {
          await sleepAbortable(glideMs, signal);
          continue;
        }
      }

      if (this.inFlight >= this.maxConcurrent) {
        await this.waitForSlot(signal);
        continue;
      }

      this.inFlight += 1;
      if (mode === "bulk") {
        this.nextBulkSlotAtMs = Math.max(this.nextBulkSlotAtMs, this.now()) + this.computeBulkSpacingMs();
      }

      let released = false;
      return () => {
        if (released) return;
        released = true;
        this.inFlight = Math.max(0, this.inFlight - 1);
        this.wakeNext();
      };
    }
  }
}

export const defaultAniListCoordinator = new AniListRateLimitCoordinator();

export function resetAniListCoordinator() {
  defaultAniListCoordinator.reset();
}

async function anilistRequestOnce<T>(
  query: string,
  variables: Record<string, unknown> | undefined,
  accessToken: string | null,
  coordinator: AniListRateLimitCoordinator,
  timeoutMs: number,
  callerSignal?: AbortSignal,
): Promise<T> {
  if (callerSignal?.aborted) {
    throw createAbortError(callerSignal.reason);
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }

  const attemptController = new AbortController();
  let timedOut = false;
  const onCallerAbort = () => attemptController.abort(callerSignal?.reason);
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  const timeoutId = setTimeout(() => {
    timedOut = true;
    attemptController.abort();
  }, timeoutMs);

  let res: Response;
  try {
    res = await fetch(GRAPHQL, {
      method: "POST",
      headers,
      body: JSON.stringify({ query, variables }),
      signal: attemptController.signal,
    });
  } catch (err) {
    if (timedOut) {
      throw new AniListError(
        `AniList request timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s`,
        408,
        null,
        true,
      );
    }
    if (callerSignal?.aborted) {
      throw createAbortError(callerSignal.reason);
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
    callerSignal?.removeEventListener("abort", onCallerAbort);
  }

  coordinator.observeResponse(res);

  if (res.status === 429) {
    const retryAfterMs = parseRetryAfterMs(
      res.headers.get("Retry-After"),
      res.headers.get("X-RateLimit-Reset"),
      coordinator.now(),
    );
    const retryAfterSec = retryAfterMs !== null ? Math.ceil(retryAfterMs / 1000) : null;
    throw new AniListError("AniList rate limit hit", 429, retryAfterSec);
  }

  const text = await res.text();
  let json: GraphQlPayload<T> | null = null;
  try {
    json = text ? (JSON.parse(text) as GraphQlPayload<T>) : null;
  } catch {
    json = null;
  }

  if (!res.ok) {
    const gqlMsg = json?.errors?.map((e) => e.message).join("; ");
    throw new AniListError(
      gqlMsg ? `AniList HTTP ${res.status}: ${gqlMsg}` : `AniList HTTP ${res.status}`,
      res.status,
    );
  }

  if (!json) {
    throw new AniListError("AniList returned invalid JSON", res.status);
  }
  if (json.errors?.length) {
    const statusHint = json.errors.find((e) => e.status)?.status;
    throw new AniListError(
      json.errors.map((e) => e.message).join("; "),
      statusHint ?? res.status,
    );
  }
  if (!json.data) {
    throw new AniListError("AniList returned no data", res.status);
  }
  return json.data;
}

/**
 * Execute an AniList GraphQL request through the shared rate-limit coordinator
 * with per-attempt abortable timeouts and bounded exponential backoff + jitter
 * for HTTP 429, transient 5xx, and transient network errors.
 */
export async function anilistRequest<T>(
  query: string,
  variables: Record<string, unknown> | undefined,
  accessToken: string | null,
  options: AniListRequestOptions = {},
): Promise<T> {
  const coordinator = options.coordinator ?? defaultAniListCoordinator;
  const timeoutMs = options.timeoutMs ?? DEFAULT_ANILIST_TIMEOUT_MS;
  const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_ANILIST_MAX_ATTEMPTS);
  const maxTotalWaitMs = Math.max(0, options.maxTotalWaitMs ?? DEFAULT_ANILIST_MAX_TOTAL_WAIT_MS);
  const mode = options.mode ?? "interactive";
  const signal = options.signal;

  let totalWaitedMs = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const release = await coordinator.acquire(mode, signal);
    let err: unknown;
    try {
      return await anilistRequestOnce<T>(query, variables, accessToken, coordinator, timeoutMs, signal);
    } catch (caught) {
      err = caught;
    } finally {
      release();
    }

    if (isAbortError(err) || signal?.aborted) {
      throw createAbortError(signal?.reason ?? err);
    }

    // Fail fast on per-attempt timeouts so stalled sockets abort within timeoutMs.
    if (err instanceof AniListError && err.isTimeout) {
      throw err;
    }

    if (err instanceof AniListError && err.status === 429) {
      const requestedWaitMs =
        err.retryAfterSeconds !== null
          ? err.retryAfterSeconds * 1000
          : coordinator.computeBackoffMs(attempt);
      const registeredWaitMs = coordinator.registerRateLimit(requestedWaitMs);
      if (attempt >= maxAttempts || totalWaitedMs + registeredWaitMs > maxTotalWaitMs) {
        throw err;
      }
      totalWaitedMs += registeredWaitMs;
      // Next iteration's coordinator.acquire() waits out the shared cooldown gate + jitter.
      continue;
    }

    const isRetryable5xx = err instanceof AniListError && isRetryableStatus(err.status);
    const isNetwork = isTransientNetworkError(err);

    if (!isRetryable5xx && !isNetwork) {
      throw err;
    }

    if (attempt >= maxAttempts) {
      throw err;
    }

    const backoffMs = coordinator.computeBackoffMs(attempt);
    if (totalWaitedMs + backoffMs > maxTotalWaitMs) {
      throw err;
    }
    totalWaitedMs += backoffMs;
    await sleepAbortable(backoffMs, signal);
  }

  throw new AniListError("AniList request failed after retries", 503);
}

/**
 * TanStack Query retry policy:
 * - Never retry aborted requests, unpaired remote errors, or non-retryable 4xx (400, 401, 403, 404, 408).
 * - Never multiply retries for AniList 429/5xx already retried by `anilistRequest`.
 */
export function shouldRetryQuery(failureCount: number, error: unknown): boolean {
  if (isAbortError(error)) return false;
  if (error instanceof AniListError) {
    if (error.status >= 400 && error.status < 500) return false;
    if (error.status >= 500) return false;
  }
  if (error instanceof Error && error.name === "RemoteUnpairedError") return false;
  return failureCount < 2;
}
