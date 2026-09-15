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

export function formatAiringAt(unix: number | null | undefined): string {
  if (unix == null || !Number.isFinite(unix)) return "";
  try {
    return new Intl.DateTimeFormat(undefined, {
      weekday: "short",
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(unix * 1000));
  } catch {
    return "";
  }
}
