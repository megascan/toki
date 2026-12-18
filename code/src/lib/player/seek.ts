/** Pure seek-bar time formatting and keyboard step calculation. */

export function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/**
 * Computes the next playback timestamp for slider keyboard interactions.
 * Returns `null` if the key is not a seek slider key.
 */
export function computeSeekTarget(
  key: string,
  shiftKey: boolean,
  current: number,
  duration: number,
): number | null {
  const step = shiftKey ? 15 : 5;
  let next: number;
  switch (key) {
    case "ArrowLeft":
    case "ArrowDown":
      next = current - step;
      break;
    case "ArrowRight":
    case "ArrowUp":
      next = current + step;
      break;
    case "PageDown":
      next = current - 30;
      break;
    case "PageUp":
      next = current + 30;
      break;
    case "Home":
      next = 0;
      break;
    case "End":
      next = duration;
      break;
    default:
      return null;
  }
  if (duration <= 0) return 0;
  return Math.max(0, Math.min(duration, next));
}
