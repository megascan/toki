/**
 * Short confirmations (design.md §33: "Episode marked as watched.").
 * `toast()` from anywhere; <Toaster> in the shell renders them.
 */
import { useSyncExternalStore } from "react";
import { announce } from "@/lib/announcer";
import { getPrefs } from "@/lib/prefs";

export type Toast = {
  id: number;
  message: string;
  tone?: "default" | "error";
  action?: { label: string; run: () => void };
  /** Total auto-dismiss duration in ms, or null when persistent. */
  durationMs: number | null;
  /** Remaining time before dismissal in ms, or null when persistent. */
  remainingMs: number | null;
  /** Epoch ms when the current countdown began, or null if paused/persistent. */
  startedAt: number | null;
  paused: boolean;
  pinned: boolean;
};

export type ToastOptions = Pick<Toast, "tone" | "action">;

let toasts: Toast[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const timers = new Map<number, number>();

function emit() {
  for (const l of listeners) l();
}

function clearTimer(id: number) {
  const handle = timers.get(id);
  if (handle !== undefined) {
    window.clearTimeout(handle);
    timers.delete(id);
  }
}

function resolveDurationMs(hasAction: boolean): number | null {
  const timing = getPrefs().toastTiming;
  if (timing === "persistent") return null;
  const base = hasAction ? 6000 : 3500;
  return timing === "extended" ? base * 10 : base;
}

export function dismissToast(id: number) {
  clearTimer(id);
  const next = toasts.filter((t) => t.id !== id);
  if (next.length === toasts.length) return;
  toasts = next;
  emit();
}

export function pauseToast(id: number) {
  const target = toasts.find((t) => t.id === id);
  if (!target || target.paused || target.pinned || target.remainingMs === null) return;
  clearTimer(id);
  const elapsed = target.startedAt != null ? Math.max(0, Date.now() - target.startedAt) : 0;
  const remainingMs = Math.max(0, target.remainingMs - elapsed);
  toasts = toasts.map((t) =>
    t.id === id ? { ...t, remainingMs, startedAt: null, paused: true } : t,
  );
  emit();
}

export function resumeToast(id: number) {
  const target = toasts.find((t) => t.id === id);
  if (!target || !target.paused || target.pinned || target.remainingMs === null) return;
  if (target.remainingMs <= 0) {
    dismissToast(id);
    return;
  }
  const now = Date.now();
  toasts = toasts.map((t) =>
    t.id === id ? { ...t, startedAt: now, paused: false } : t,
  );
  timers.set(id, window.setTimeout(() => dismissToast(id), target.remainingMs));
  emit();
}

export function togglePinToast(id: number) {
  const target = toasts.find((t) => t.id === id);
  if (!target) return;
  if (!target.pinned) {
    clearTimer(id);
    const elapsed =
      !target.paused && target.startedAt != null ? Math.max(0, Date.now() - target.startedAt) : 0;
    const remainingMs =
      target.remainingMs === null ? null : Math.max(0, target.remainingMs - elapsed);
    toasts = toasts.map((t) =>
      t.id === id ? { ...t, remainingMs, startedAt: null, paused: true, pinned: true } : t,
    );
    emit();
    return;
  }
  // Unpinning: resume countdown if a finite duration remains.
  if (target.remainingMs === null) {
    toasts = toasts.map((t) => (t.id === id ? { ...t, pinned: false, paused: false } : t));
    emit();
    return;
  }
  if (target.remainingMs <= 0) {
    dismissToast(id);
    return;
  }
  const now = Date.now();
  toasts = toasts.map((t) =>
    t.id === id ? { ...t, pinned: false, paused: false, startedAt: now } : t,
  );
  timers.set(id, window.setTimeout(() => dismissToast(id), target.remainingMs));
  emit();
}

export function toast(message: string, opts: ToastOptions = {}): number {
  const id = nextId++;
  const durationMs = resolveDurationMs(Boolean(opts.action));
  const startedAt = durationMs !== null ? Date.now() : null;
  const item: Toast = {
    id,
    message,
    ...opts,
    durationMs,
    remainingMs: durationMs,
    startedAt,
    paused: false,
    pinned: false,
  };
  // Newest last; keep the stack short and clear timers for evicted items.
  const combined = [...toasts, item];
  if (combined.length > 3) {
    for (const evicted of combined.slice(0, combined.length - 3)) {
      clearTimer(evicted.id);
    }
  }
  toasts = combined.slice(-3);
  if (durationMs !== null) {
    timers.set(id, window.setTimeout(() => dismissToast(id), durationMs));
  }
  announce(message, opts.tone === "error" ? "assertive" : "polite");
  emit();
  return id;
}

export function useToasts(): Toast[] {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => toasts,
  );
}
