/**
 * Shared live-region announcer for screen readers (WCAG 2.2 SC 4.1.3, ARIA22, ARIA19).
 *
 * Uses alternating dual slots per politeness channel so identical repeated
 * announcements (e.g. "Copied", "+10s") always mutate the DOM and re-announce
 * reliably across NVDA, JAWS, and VoiceOver without setTimeout race conditions.
 */
import { useSyncExternalStore } from "react";

export type AnnouncePoliteness = "polite" | "assertive";

export type AnnouncerState = {
  polite: [string, string];
  assertive: [string, string];
};

let state: AnnouncerState = {
  polite: ["", ""],
  assertive: ["", ""],
};
const slotIndex: Record<AnnouncePoliteness, 0 | 1> = {
  polite: 0,
  assertive: 0,
};
const listeners = new Set<() => void>();

function emit() {
  for (const l of listeners) l();
}

/** Queue a screen reader announcement on the persistent `<LiveAnnouncer />`. */
export function announce(message: string, politeness: AnnouncePoliteness = "polite") {
  const trimmed = message.trim();
  if (!trimmed) return;
  const nextSlot: 0 | 1 = slotIndex[politeness] === 0 ? 1 : 0;
  slotIndex[politeness] = nextSlot;
  const nextPair: [string, string] = nextSlot === 0 ? [trimmed, ""] : ["", trimmed];
  state = {
    ...state,
    [politeness]: nextPair,
  };
  emit();
}

export function clearAnnouncements() {
  state = {
    polite: ["", ""],
    assertive: ["", ""],
  };
  emit();
}

export function useAnnouncerState(): AnnouncerState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}
