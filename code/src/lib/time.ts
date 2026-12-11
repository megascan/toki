/** Format AniList `timeUntilAiring` (seconds) for schedule chips. */
export function formatTimeUntil(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return "—";
  const s = Math.floor(seconds);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d >= 2) return `${d}d`;
  if (d === 1) return h > 0 ? `1d ${h}h` : "1d";
  if (h >= 1) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  if (m >= 1) return `${m}m`;
  return "soon";
}

/** "just now" / "5m ago" / "3h ago" / "2d ago" / "4mo ago" / "2y ago" for a unix-seconds timestamp. */
export function formatTimeAgo(unixSeconds: number, nowMs = Date.now()): string {
  const s = Math.max(0, nowMs / 1000 - unixSeconds);
  const days = Math.floor(s / 86_400);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (days < 1) return `${Math.floor(s / 3600)}h ago`;
  if (days < 60) return `${days}d ago`;
  if (days < 365) return `${Math.floor(days / 30)}mo ago`;
  return `${Math.floor(days / 365)}y ago`;
}
