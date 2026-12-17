/**
 * Short confirmations (design.md §33: "Episode marked as watched.").
 * `toast()` from anywhere; <Toaster> in the shell renders them.
 */
import { useSyncExternalStore } from "react";

export type Toast = {
  id: number;
  message: string;
  tone?: "default" | "error";
  action?: { label: string; run: () => void };
};

let toasts: Toast[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const timers = new Map<number, number>();

function emit() {
  for (const l of listeners) l();
}

export function dismissToast(id: number) {
  window.clearTimeout(timers.get(id));
  timers.delete(id);
  toasts = toasts.filter((t) => t.id !== id);
  emit();
}

export function toast(
  message: string,
  opts: Omit<Toast, "id" | "message"> = {},
): number {
  const id = nextId++;
  // Newest last; keep the stack short.
  toasts = [...toasts, { id, message, ...opts }].slice(-3);
  timers.set(
    id,
    window.setTimeout(() => dismissToast(id), opts.action ? 6000 : 3500),
  );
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
