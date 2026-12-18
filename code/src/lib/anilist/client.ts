import { sleep } from "@/lib/utils";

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

export function isAuthFailure(err: unknown): boolean {
  return err instanceof AniListError && err.status === 401;
}

export type UnauthorizedEvent = {
  token: string;
  error: AniListError;
};

type UnauthorizedListener = (event: UnauthorizedEvent) => void;

const unauthorizedListeners = new Set<UnauthorizedListener>();

export function onAniListUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

function emitUnauthorized(event: UnauthorizedEvent): void {
  for (const listener of unauthorizedListeners) {
    try {
      listener(event);
    } catch (e) {
      console.error("toki: unauthorized listener failed", e);
    }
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
    throw new AniListError("AniList rate limit hit", 429, parseRetryAfter(res));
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
    const err = new AniListError(
      gqlMsg ? `AniList HTTP ${res.status}: ${gqlMsg}` : `AniList HTTP ${res.status}`,
      res.status,
    );
    if (res.status === 401 && accessToken) {
      emitUnauthorized({ token: accessToken, error: err });
    }
    throw err;
  }

  if (!json) {
    throw new AniListError("AniList returned invalid JSON", res.status);
  }
  if (json.errors?.length) {
    const statusHint = json.errors.find((e) => e.status)?.status;
    const status = statusHint ?? res.status;
    const err = new AniListError(
      json.errors.map((e) => e.message).join("; "),
      status,
    );
    if (status === 401 && accessToken) {
      emitUnauthorized({ token: accessToken, error: err });
    }
    throw err;
  }
  if (!json.data) {
    throw new AniListError("AniList returned no data", res.status);
  }
  return json.data;
}

/** One automatic wait+retry on 429 (cap 60s, default 5s). */
export async function anilistRequest<T>(
  query: string,
  variables: Record<string, unknown> | undefined,
  accessToken: string | null,
): Promise<T> {
  try {
    return await anilistRequestOnce<T>(query, variables, accessToken);
  } catch (err) {
    if (!(err instanceof AniListError) || err.status !== 429) throw err;
    const waitSec = Math.min(60, Math.max(1, err.retryAfterSeconds ?? 5));
    await sleep(waitSec * 1000);
    return anilistRequestOnce<T>(query, variables, accessToken);
  }
}
