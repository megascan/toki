/**
 * Short confirmations (design.md §33: "Episode marked as watched.").
 * `toast()` from anywhere; <Toaster> in the shell renders them.
 */
import { useSyncExternalStore } from "react";
import { runtimeClearTimeout, runtimeSetTimeout, type TimerId } from "@/lib/runtime";

export type Toast = {
  id: number;
  message: string;
  tone?: "default" | "error";
  action?: { label: string; run: () => void };
};

let toasts: Toast[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const timers = new Map<number, TimerId>();

function emit() {
  for (const l of listeners) l();
}

export function dismissToast(id: number) {
  runtimeClearTimeout(timers.get(id));
  timers.delete(id);
  toasts = toasts.filter((t) => t.id !== id);
  emit();
}

export function toast(message: string, opts: Omit<Toast, "id" | "message"> = {}): number {
  const id = nextId++;
  // Newest last; keep the stack short.
  toasts = [...toasts, { id, message, ...opts }].slice(-3);
  timers.set(id, runtimeSetTimeout(() => dismissToast(id), opts.action ? 6000 : 3500));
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

/** Reset toast stack, counter, listeners, and active timers (intended for tests). */
export function resetToasts(): void {
  for (const id of timers.values()) {
    runtimeClearTimeout(id);
  }
  timers.clear();
  toasts = [];
  nextId = 1;
  listeners.clear();
}
