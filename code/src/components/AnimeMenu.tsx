/**
 * Right-click (desktop) / press-and-hold (touch) menu for any anime in Toki.
 *
 * Elements opt in by spreading `animeTarget(media)` — just a `data-anime-id`
 * attribute; the media is kept in a small registry. One <AnimeMenuHost> in the
 * shell listens on the document, so cards don't need their own handlers (and
 * nothing collides with the hover card's pointer handlers). The menu reads the
 * live list entry, so it always shows the current status and progress.
 *
 * Opens on: contextmenu, a 500 ms touch hold (cancelled by moving > 10 px),
 * and the keyboard Menu key / Shift+F10 on a focused card. Touch gets a bottom
 * sheet with big rows; mouse and keyboard get a menu at the pointer.
 */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import {
  Bookmark,
  Check,
  CheckCircle2,
  Copy,
  ExternalLink,
  Info,
  Minus,
  Pause,
  Play,
  Plus,
  RotateCcw,
  Trash2,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import { Cover } from "@/components/anime";
import { ModalSurface } from "@/components/ModalSurface";
import { mediaDisplayTitle } from "@/lib/anilist/api";
import { openExternal } from "@/lib/anilist/auth";
import { useBumpProgress, useDeleteListEntry, useSaveListEntry } from "@/lib/anilist/hooks";
import type { Media, MediaListEntry, MediaListStatus } from "@/lib/anilist/types";
import { useListedMap } from "@/lib/discover/hooks";
import { focusElement, focusMainLandmark } from "@/lib/focus";
import { toast } from "@/lib/toast";
import { cn, statusLabel } from "@/lib/utils";

// ─── Registry ───────────────────────────────────────────────────────────────

export type MenuMedia = Pick<Media, "id" | "title" | "coverImage"> & {
  episodes?: number | null;
  synonyms?: string[] | null;
  siteUrl?: string | null;
};

const registry = new Map<number, MenuMedia>();

/** Spread on the element that represents a show: `<article {...animeTarget(media)}>`. */
export function animeTarget(media: MenuMedia): { "data-anime-id": number } {
  registry.set(media.id, media);
  return { "data-anime-id": media.id };
}

// ─── Host ───────────────────────────────────────────────────────────────────

type Opened = {
  media: MenuMedia;
  x: number;
  y: number;
  sheet: boolean;
  trigger: HTMLElement;
  container: HTMLElement | null;
  index: number;
};

function focusCardTrigger(el: HTMLElement | null | undefined): boolean {
  if (!el || !el.isConnected) return false;
  const target = el.matches("a, button, [tabindex]")
    ? el
    : el.querySelector<HTMLElement>("a, button, [tabindex]");
  return focusElement(target);
}

function findCardContainer(el: HTMLElement): HTMLElement | null {
  let parent = el.parentElement;
  while (parent && parent !== document.body) {
    if (parent.querySelectorAll("[data-anime-id]").length > 1 || /^(UL|OL|SECTION|MAIN)$/.test(parent.tagName)) {
      return parent;
    }
    parent = parent.parentElement;
  }
  return el.parentElement;
}

/** Restore focus to the triggering card, or to an adjacent card if it unmounted, or `<main>`. */
function restoreCardFocus(opened: Opened): void {
  if (focusCardTrigger(opened.trigger)) return;
  if (opened.container?.isConnected) {
    const cards = [...opened.container.querySelectorAll<HTMLElement>("[data-anime-id]")];
    if (cards.length > 0) {
      const idx = Math.min(Math.max(0, opened.index), cards.length - 1);
      if (focusCardTrigger(cards[idx])) return;
    }
  }
  focusMainLandmark();
}

const HOLD_MS = 500;
const HOLD_SLOP = 10;

export function AnimeMenuHost({ phone }: { phone: boolean }) {
  const [menu, setMenu] = useState<Opened | null>(null);
  const pendingRestoreRef = useRef<Opened | null>(null);
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  useEffect(() => {
    pendingRestoreRef.current = null;
    setMenu(null);
  }, [pathname]);

  // Restore focus AFTER AnimeMenu / ModalSurface unmounts and closes its <dialog>.
  useLayoutEffect(() => {
    if (!menu && pendingRestoreRef.current) {
      const target = pendingRestoreRef.current;
      pendingRestoreRef.current = null;
      restoreCardFocus(target);
    }
  }, [menu]);

  useEffect(() => {
    const find = (t: EventTarget | null) => (t instanceof Element ? t.closest<HTMLElement>("[data-anime-id]") : null);
    const openFor = (el: HTMLElement, x: number, y: number, sheet: boolean) => {
      const media = registry.get(Number(el.dataset.animeId));
      if (!media) return false;
      const container = findCardContainer(el);
      const cards = container ? [...container.querySelectorAll<HTMLElement>("[data-anime-id]")] : [];
      const index = cards.indexOf(el);
      setMenu({ media, x, y, sheet, trigger: el, container, index });
      return true;
    };

    let hold: { el: HTMLElement; x: number; y: number; timer: number } | null = null;
    let swallowClickUntil = 0;
    let heldAt = 0;
    const cancelHold = () => {
      if (hold) window.clearTimeout(hold.timer);
      hold = null;
    };

    function onContextMenu(e: MouseEvent) {
      const el = find(e.target);
      // Text fields keep the native menu (copy / paste).
      if (!el || (e.target as Element).closest("input, textarea, [contenteditable]")) return;
      e.preventDefault();
      // Android fires contextmenu for a long press too — the hold already opened it.
      if (Date.now() - heldAt < 1000) return;
      const touch = "pointerType" in e && (e as PointerEvent).pointerType === "touch";
      openFor(el, e.clientX, e.clientY, phone || touch);
    }

    function onTouchStart(e: TouchEvent) {
      cancelHold();
      const el = find(e.target);
      if (!el || e.touches.length !== 1) return;
      const t = e.touches[0];
      hold = {
        el,
        x: t.clientX,
        y: t.clientY,
        timer: window.setTimeout(() => {
          if (hold && openFor(hold.el, hold.x, hold.y, true)) {
            heldAt = Date.now();
            swallowClickUntil = heldAt + 1000;
            navigator.vibrate?.(10);
          }
          hold = null;
        }, HOLD_MS),
      };
    }

    function onTouchMove(e: TouchEvent) {
      const t = e.touches[0];
      if (hold && t && Math.hypot(t.clientX - hold.x, t.clientY - hold.y) > HOLD_SLOP) cancelHold();
    }

    // The finger lifting after a hold would otherwise "click" the card underneath.
    function onClickCapture(e: MouseEvent) {
      if (Date.now() < swallowClickUntil) {
        e.preventDefault();
        e.stopPropagation();
        swallowClickUntil = 0;
      }
    }

    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== "ContextMenu" && !(e.shiftKey && e.key === "F10")) return;
      const el = find(document.activeElement);
      if (!el) return;
      e.preventDefault();
      const r = (document.activeElement as HTMLElement).getBoundingClientRect();
      openFor(el, r.left + 12, r.top + Math.min(r.height, 36), phone);
    }

    document.addEventListener("contextmenu", onContextMenu);
    document.addEventListener("touchstart", onTouchStart, { passive: true });
    document.addEventListener("touchmove", onTouchMove, { passive: true });
    document.addEventListener("touchend", cancelHold);
    document.addEventListener("touchcancel", cancelHold);
    document.addEventListener("click", onClickCapture, true);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      cancelHold();
      document.removeEventListener("contextmenu", onContextMenu);
      document.removeEventListener("touchstart", onTouchStart);
      document.removeEventListener("touchmove", onTouchMove);
      document.removeEventListener("touchend", cancelHold);
      document.removeEventListener("touchcancel", cancelHold);
      document.removeEventListener("click", onClickCapture, true);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [phone]);

  if (!menu) return null;
  return (
    <AnimeMenu
      key={`${menu.media.id}:${menu.x}:${menu.y}`}
      opened={menu}
      onClose={(refocus) => {
        if (refocus) pendingRestoreRef.current = menu;
        setMenu(null);
      }}
    />
  );
}

// ─── Menu ───────────────────────────────────────────────────────────────────

const STATUSES: { status: MediaListStatus; icon: LucideIcon }[] = [
  { status: "CURRENT", icon: Play },
  { status: "PLANNING", icon: Bookmark },
  { status: "COMPLETED", icon: CheckCircle2 },
  { status: "PAUSED", icon: Pause },
  { status: "DROPPED", icon: XCircle },
  { status: "REPEATING", icon: RotateCcw },
];

function errorText(e: unknown): string {
  return e instanceof Error && e.message ? `Couldn't update your list: ${e.message}` : "Couldn't update your list.";
}

function AnimeMenu({ opened, onClose }: { opened: Opened; onClose: (refocus?: boolean) => void }) {
  const { media, sheet } = opened;
  const entry = useListedMap().get(media.id);
  const save = useSaveListEntry();
  const del = useDeleteListEntry();
  const { bump } = useBumpProgress();
  const navigate = useNavigate();
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: opened.x, top: opened.y, ready: sheet });
  const title = mediaDisplayTitle(media);
  const total = media.episodes ?? null;

  // Keep the menu on screen: flip left/up when it would overflow.
  useLayoutEffect(() => {
    if (sheet || !ref.current) return;
    const { width, height } = ref.current.getBoundingClientRect();
    const m = 8;
    const left = opened.x + width > window.innerWidth - m ? Math.max(m, opened.x - width) : opened.x;
    const top = opened.y + height > window.innerHeight - m ? Math.max(m, opened.y - height) : opened.y;
    setPos({ left, top, ready: true });
  }, [sheet, opened.x, opened.y]);

  // Focus the first item once it's visible (both desktop popup and mobile sheet).
  useLayoutEffect(() => {
    if (sheet) {
      focusElement(ref.current?.querySelector<HTMLElement>("button:not([disabled])"));
    } else if (pos.ready) {
      ref.current?.querySelector<HTMLElement>("[role^='menuitem']:not([disabled])")?.focus();
    }
  }, [sheet, pos.ready]);

  // Desktop popup: dismiss on outside press, scroll, resize, or leaving the window.
  // Mobile sheet handles backdrop click and Escape natively via ModalSurface.
  useEffect(() => {
    if (sheet) return;
    const outside = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const close = () => onClose();
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !ref.current?.contains(document.activeElement)) onClose(true);
    };
    document.addEventListener("keydown", escape);
    document.addEventListener("pointerdown", outside, true);
    window.addEventListener("scroll", outside, true);
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("keydown", escape);
      document.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("scroll", outside, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
    };
  }, [sheet, onClose]);

  function onMenuKeyDown(e: ReactKeyboardEvent) {
    const items = [...(ref.current?.querySelectorAll<HTMLElement>("[role^='menuitem']:not([disabled])") ?? [])];
    const i = items.indexOf(document.activeElement as HTMLElement);
    const go = (n: number) => items[(n + items.length) % items.length]?.focus();
    if (e.key === "ArrowDown") go(i + 1);
    else if (e.key === "ArrowUp") go(i - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(items.length - 1);
    else if (e.key === "Escape" || e.key === "Tab") onClose(true);
    else return;
    e.preventDefault();
  }

  function onSheetKeyDown(e: ReactKeyboardEvent<HTMLDialogElement>) {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    const items = [...(ref.current?.querySelectorAll<HTMLElement>("button:not([disabled])") ?? [])];
    if (!items.length) return;
    const i = items.indexOf(document.activeElement as HTMLElement);
    const go = (n: number) => items[(n + items.length) % items.length]?.focus();
    if (e.key === "ArrowDown") go(i < 0 ? 0 : i + 1);
    else if (e.key === "ArrowUp") go(i < 0 ? items.length - 1 : i - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(items.length - 1);
    e.preventDefault();
  }

  // ── Actions ──

  function watchForCardUnmount() {
    const check = () => {
      if (opened.trigger.isConnected) return false;
      if (!document.activeElement || document.activeElement === document.body) {
        restoreCardFocus(opened);
      }
      return true;
    };
    if (check()) return;
    const observer = new MutationObserver(() => {
      if (check()) cleanup();
    });
    const onInteract = () => cleanup();
    const timer = window.setTimeout(() => cleanup(), 2000);
    function cleanup() {
      observer.disconnect();
      window.clearTimeout(timer);
      document.removeEventListener("pointerdown", onInteract, true);
      document.removeEventListener("keydown", onInteract, true);
    }
    observer.observe(document.body, { childList: true, subtree: true });
    document.addEventListener("pointerdown", onInteract, true);
    document.addEventListener("keydown", onInteract, true);
  }

  async function setStatus(status: MediaListStatus) {
    onClose(true);
    watchForCardUnmount();
    const completing = status === "COMPLETED" && total != null;
    try {
      if (entry) {
        if (entry.status === status) return;
        const before = { status: entry.status, progress: entry.progress };
        await save.mutateAsync({ id: entry.id, mediaId: media.id, status, ...(completing ? { progress: total } : {}) });
        toast(`Moved ${title} to ${statusLabel(status)}.`, {
          action: { label: "Undo", run: () => void save.mutateAsync({ id: entry.id, mediaId: media.id, ...before }) },
        });
      } else {
        const created = await save.mutateAsync({ mediaId: media.id, status, ...(completing ? { progress: total } : {}) });
        toast(`Added ${title} to ${statusLabel(status)}.`, {
          action: { label: "Undo", run: () => void del.mutateAsync(created.id) },
        });
      }
    } catch (e) {
      toast(errorText(e), { tone: "error" });
    }
  }

  async function remove(e: MediaListEntry) {
    onClose(true);
    watchForCardUnmount();
    const snapshot = { mediaId: media.id, status: e.status, progress: e.progress, score: e.score, notes: e.notes };
    try {
      await del.mutateAsync(e.id);
      toast(`Removed ${title} from your list.`, {
        action: { label: "Undo", run: () => void save.mutateAsync(snapshot) },
      });
    } catch (err) {
      toast(errorText(err), { tone: "error" });
    }
  }

  async function step(e: MediaListEntry, dir: 1 | -1) {
    try {
      if (dir > 0) {
        const finishing = total != null && e.progress + 1 >= total;
        await bump(e);
        if (finishing) toast(`Finished ${title}. Nice!`);
      } else {
        await save.mutateAsync({ id: e.id, mediaId: media.id, progress: Math.max(0, e.progress - 1) });
      }
    } catch (err) {
      toast(errorText(err), { tone: "error" });
    }
  }

  // ── Render ──

  const subtitle = entry
    ? `${statusLabel(entry.status)}${entry.progress > 0 || entry.status === "CURRENT" ? ` · Ep ${entry.progress}${total ? ` / ${total}` : ""}` : ""}`
    : "Not on your list";
  const canStep = entry && entry.status !== "PLANNING";

  const body = (
    <>
      <div className={cn("flex items-center gap-3", sheet ? "px-4 pb-3 pt-1" : "px-2.5 pb-2 pt-1.5")}>
        <Cover entry={{ media }} size="medium" className={cn("shrink-0 rounded", sheet ? "h-16 w-11" : "h-12 w-8")} />
        <div className="min-w-0">
          <div className={cn("line-clamp-2 font-semibold leading-snug text-text", sheet ? "text-[15px]" : "text-[13px]")}>{title}</div>
          <div className="mt-0.5 text-xs text-text-muted">{subtitle}</div>
        </div>
      </div>

      {canStep ? (
        <div className={cn("flex items-center justify-between border-t border-border", sheet ? "px-4 py-2.5" : "px-2.5 py-1.5")}>
          <span className={cn("text-text-secondary", sheet ? "text-[15px]" : "text-[13px]")}>Progress</span>
          <div className="flex items-center gap-1">
            <StepButton
              label={`Unmark episode ${entry.progress}`}
              icon={Minus}
              disabled={entry.progress <= 0}
              big={sheet}
              onClick={() => void step(entry, -1)}
            />
            <span className={cn("min-w-[4.5rem] text-center font-semibold tabular-nums text-text", sheet ? "text-[15px]" : "text-[13px]")}>
              {entry.progress}
              <span className="font-normal text-text-muted"> / {total ?? "?"}</span>
            </span>
            <StepButton
              label={`Mark episode ${entry.progress + 1} watched`}
              icon={Plus}
              disabled={total != null && entry.progress >= total}
              big={sheet}
              onClick={() => void step(entry, 1)}
            />
          </div>
        </div>
      ) : null}

      <Group label={entry ? "Move to" : "Add to your list"} sheet={sheet}>
        {(entry ? STATUSES : STATUSES.filter((s) => ["CURRENT", "PLANNING", "COMPLETED"].includes(s.status))).map(({ status, icon }) => (
          <Item
            key={status}
            icon={icon}
            label={entry ? statusLabel(status) : status === "CURRENT" ? "Start watching" : statusLabel(status)}
            checked={entry ? entry.status === status : undefined}
            sheet={sheet}
            onSelect={() => void setStatus(status)}
          />
        ))}
      </Group>

      <Group sheet={sheet}>
        <Item
          icon={Info}
          label="Open details"
          sheet={sheet}
          onSelect={() => {
            onClose();
            void navigate({ to: "/media/$id", params: { id: String(media.id) } });
          }}
        />
        <Item
          icon={ExternalLink}
          label="Open on AniList"
          sheet={sheet}
          onSelect={() => {
            onClose();
            void openExternal(media.siteUrl ?? `https://anilist.co/anime/${media.id}`);
          }}
        />
        <Item
          icon={Copy}
          label="Copy title"
          sheet={sheet}
          onSelect={() => {
            onClose(true);
            void navigator.clipboard.writeText(title).then(
              () => toast("Copied the title."),
              () => toast("Couldn't copy the title.", { tone: "error" }),
            );
          }}
        />
      </Group>

      {entry ? (
        <Group sheet={sheet}>
          <Item icon={Trash2} label="Remove from list" danger sheet={sheet} onSelect={() => void remove(entry)} />
        </Group>
      ) : null}
    </>
  );

  if (sheet) {
    return (
      <ModalSurface
        open
        onClose={() => onClose(true)}
        label={title}
        variant="sheet"
        restoreFocus={false}
        onKeyDown={onSheetKeyDown}
      >
        <div ref={ref}>
          <div className="mx-auto mb-2 h-1 w-10 rounded-full bg-border" aria-hidden />
          {body}
          <div className="sticky bottom-0 bg-surface px-3 pb-1 pt-2">
            <button
              type="button"
              onClick={() => onClose(true)}
              className="h-12 w-full rounded-lg bg-surface-active text-[15px] font-semibold text-text"
            >
              Cancel
            </button>
          </div>
        </div>
      </ModalSurface>
    );
  }

  return (
    <div
      ref={ref}
      role="menu"
      aria-label={title}
      onKeyDown={onMenuKeyDown}
      onContextMenu={(e) => e.preventDefault()}
      style={{ left: pos.left, top: pos.top, visibility: pos.ready ? "visible" : "hidden" }}
      className="toki-step-in fixed z-[70] w-64 rounded-lg border border-border bg-surface p-1 shadow-xl shadow-black/50"
    >
      {body}
    </div>
  );
}

function Group({ label, sheet, children }: { label?: string; sheet: boolean; children: ReactNode }) {
  return (
    <div className={cn("border-t border-border", sheet ? "px-2 py-1.5" : "py-1")} role="group" aria-label={label}>
      {label ? <div className={cn("toki-section-title", sheet ? "px-2 pb-1 pt-1.5" : "px-2.5 pb-0.5 pt-1")}>{label}</div> : null}
      {children}
    </div>
  );
}

function Item({
  icon: Icon,
  label,
  onSelect,
  checked,
  danger,
  sheet,
}: {
  icon: LucideIcon;
  label: string;
  onSelect: () => void;
  checked?: boolean;
  danger?: boolean;
  sheet: boolean;
}) {
  return (
    <button
      type="button"
      role={sheet ? undefined : checked === undefined ? "menuitem" : "menuitemradio"}
      aria-checked={sheet ? undefined : checked}
      aria-pressed={sheet && checked !== undefined ? checked : undefined}
      tabIndex={sheet ? undefined : -1}
      onClick={onSelect}
      className={cn(
        "flex w-full items-center gap-2.5 rounded-md text-left transition-colors duration-100",
        sheet ? "h-11 px-2 text-[15px]" : "h-8 px-2.5 text-[13px] outline-none",
        danger
          ? "text-error hover:bg-error/10 focus-visible:bg-error/10"
          : "text-text hover:bg-surface-hover focus-visible:bg-surface-hover",
        checked && "text-accent",
      )}
    >
      <Icon className={cn("shrink-0", sheet ? "size-[18px]" : "size-4", danger ? "text-error" : checked ? "text-accent" : "text-text-muted")} aria-hidden />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {checked ? <Check className="size-4 shrink-0 text-accent" aria-hidden /> : null}
    </button>
  );
}

function StepButton({
  label,
  icon: Icon,
  onClick,
  disabled,
  big,
}: {
  label: string;
  icon: LucideIcon;
  onClick: () => void;
  disabled?: boolean;
  big: boolean;
}) {
  return (
    <button
      type="button"
      role={big ? undefined : "menuitem"}
      tabIndex={big ? undefined : -1}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "flex items-center justify-center rounded-md border border-border text-text-secondary transition-colors hover:border-accent/50 hover:text-accent focus-visible:border-accent/50 focus-visible:text-accent disabled:pointer-events-none disabled:opacity-35",
        big ? "size-10" : "size-7 outline-none",
      )}
    >
      <Icon className={big ? "size-4" : "size-3.5"} aria-hidden />
    </button>
  );
}
