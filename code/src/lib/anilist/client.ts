const GRAPHQL = "https://graphql.anilist.co";

export class AniListError extends Error {
  status: number;
  retryAfterSeconds: number | null;

  constructor(message: string, status: number, retryAfterSeconds: number | null = null) {
    super(message);
    this.name = "AniListError";
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

type GraphQlPayload<T> = {
  data?: T;
  errors?: Array<{ message: string; status?: number }>;
};

function parseRetryAfter(res: Response): number | null {
  const raw = res.headers.get("Retry-After") ?? res.headers.get("X-RateLimit-Reset");
  if (!raw) return null;
  const asNumber = Number(raw);
  if (Number.isFinite(asNumber)) {
    // X-RateLimit-Reset is often a unix timestamp
    if (asNumber > 1_000_000_000) {
      return Math.max(0, asNumber - Math.floor(Date.now() / 1000));
    }
    return asNumber;
  }
  return null;
}

const DEFAULT_MAX_CONCURRENCY = 4;

let maxConcurrency = DEFAULT_MAX_CONCURRENCY;
let inFlight = 0;
const waiters: Array<() => void> = [];
let cooldownUntil = 0;

/** Configure the shared max concurrent AniList requests (defaults to 4). */
export function setAniListConcurrencyLimit(limit: number): void {
  maxConcurrency = Math.max(1, Math.floor(limit));
  drainQueue();
}

/** Reset scheduler cooldown and concurrency limit (for tests). */
export function resetAniListScheduler(): void {
  maxConcurrency = DEFAULT_MAX_CONCURRENCY;
  cooldownUntil = 0;
  drainQueue();
}

function drainQueue(): void {
  while (inFlight < maxConcurrency && waiters.length > 0) {
    const next = waiters.shift()!;
    inFlight += 1;
    next();
  }
}

function acquireSlot(): Promise<void> {
  if (inFlight < maxConcurrency) {
    inFlight += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    waiters.push(resolve);
  });
}

function releaseSlot(): void {
  inFlight -= 1;
  drainQueue();
}

async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
  await acquireSlot();
  try {
    return await fn();
  } finally {
    releaseSlot();
  }
}

function recordCooldown(waitMs: number): void {
  const until = Date.now() + waitMs;
  if (until > cooldownUntil) cooldownUntil = until;
}

async function waitForCooldown(): Promise<void> {
  while (true) {
    const remaining = cooldownUntil - Date.now();
    if (remaining <= 0) return;
    await sleep(remaining);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function anilistRequestOnce<T>(
  query: string,
  variables: Record<string, unknown> | undefined,
  accessToken: string | null,
): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }

  const res = await fetch(GRAPHQL, {
    method: "POST",
    headers,
    body: JSON.stringify({ query, variables }),
  });

  if (res.status === 429) {
    const retryAfter = parseRetryAfter(res);
    const waitSec = Math.min(60, Math.max(1, retryAfter ?? 5));
    // Record shared cooldown before throwing so queued siblings pause before sending.
    recordCooldown(waitSec * 1000);
    throw new AniListError("AniList rate limit hit", 429, retryAfter);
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
 * Bounded-concurrency AniList GraphQL request with a shared 429 cooldown gate
 * and one automatic wait+retry on 429 (cap 60s, default 5s).
 */
export async function anilistRequest<T>(
  query: string,
  variables: Record<string, unknown> | undefined,
  accessToken: string | null,
): Promise<T> {
  const runAttempt = () =>
    withSlot(async () => {
      await waitForCooldown();
      return anilistRequestOnce<T>(query, variables, accessToken);
    });
  try {
    return await runAttempt();
  } catch (err) {
    if (!(err instanceof AniListError) || err.status !== 429) throw err;
    return runAttempt();
  }
}
