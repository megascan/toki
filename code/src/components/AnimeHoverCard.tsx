/**
 * Accessible hover-and-focus preview primitive (design.md §30, WCAG 2.2 SC 1.4.13):
 * resting the pointer or moving keyboard focus onto a cover/tile opens a floating
 * preview panel beside it. Panels stay hoverable across the gap, dismiss on Escape
 * without moving focus, and link to their trigger via `aria-describedby`.
 *
 * Usage: `const hover = useAnimeHoverCard(media)`, spread `hover.trigger` on the
 * element to watch, render `hover.card` anywhere inside the component.
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type PointerEvent,
  type ReactNode,
  type RefCallback,
} from "react";
import { createPortal } from "react-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Cover, StatusLabel, episodeText } from "@/components/anime";
import { Img } from "@/components/Img";
import { fetchMediaPreviewById, mediaDisplayTitle } from "@/lib/anilist/api";
import { seasonLabel } from "@/lib/anilist/browse";
import { formatScore, userScore10 } from "@/lib/anilist/derive";
import type { Media } from "@/lib/anilist/types";
import { useAuth } from "@/lib/auth-context";
import { cleanDescription } from "@/lib/discover/embedder";
import { mediaStatusLabel } from "@/lib/discover/discord";
import { useListedMap } from "@/lib/discover/hooks";
import { formatTimeUntil } from "@/lib/time";
import { cn } from "@/lib/utils";

/** Anything with an id, title and cover; the rest is filled in from AniList when the card opens. */
export type HoverMedia = Pick<Media, "id" | "title" | "coverImage"> & Partial<Omit<Media, "id" | "title" | "coverImage">>;

const OPEN_DELAY = 450;
/** Moving from one card straight to the next opens it almost at once. */
const WARM_DELAY = 120;
const WARM_WINDOW = 600;
/** Keyboard focus opens faster than mouse hover so Tab navigation feels responsive. */
const FOCUS_DELAY = 150;
/** Grace window on pointer leave so crossing the gap onto the panel never drops hover. */
const CLOSE_DELAY = 150;
const CARD_WIDTH = 320;
const GAP = 10;
const MARGIN = 8;

let lastClosedAt = 0;
/** Ensures at most one floating preview panel renders in document.body at a time. */
let activeClose: (() => void) | null = null;

export interface HoverPanelProps {
  id: string;
  role: "tooltip";
  ref: RefCallback<HTMLDivElement>;
  onPointerEnter: (e: PointerEvent<HTMLElement>) => void;
  onPointerLeave: (e: PointerEvent<HTMLElement>) => void;
}

function matchesFocusVisible(el: HTMLElement): boolean {
  try {
    return el.matches(":focus-visible");
  } catch {
    return true;
  }
}

/**
 * Hover and focus timing shared by every preview panel (anime, categories):
 * opens after a rest on mouse hover or keyboard `:focus-visible`, stays open
 * across the gap onto the panel with a 150ms grace timer, dismisses on Escape
 * without moving focus, and enforces a single active preview across the page.
 */
export function useHoverAnchor() {
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const panelId = useId();

  const openTimer = useRef<number | undefined>(undefined);
  const closeTimer = useRef<number | undefined>(undefined);
  const triggerElRef = useRef<HTMLElement | null>(null);
  const toggleElRef = useRef<HTMLElement | null>(null);
  const panelElRef = useRef<HTMLDivElement | null>(null);

  const pointerInTriggerRef = useRef(false);
  const pointerInPanelRef = useRef(false);
  const focusedRef = useRef(false);
  const pinnedRef = useRef(false);
  const pointerDismissedRef = useRef(false);
  const focusDismissedRef = useRef(false);

  const clearTimers = useCallback(() => {
    window.clearTimeout(openTimer.current);
    window.clearTimeout(closeTimer.current);
  }, []);

  const close = useCallback(() => {
    clearTimers();
    pinnedRef.current = false;
    pointerInPanelRef.current = false;
    if (activeClose === close) activeClose = null;
    setAnchor((prev) => {
      if (prev) lastClosedAt = Date.now();
      return null;
    });
  }, [clearTimers]);

  const openAt = useCallback(
    (rect: DOMRect) => {
      if (activeClose && activeClose !== close) activeClose();
      activeClose = close;
      setAnchor(rect);
    },
    [close],
  );

  const scheduleClose = useCallback(() => {
    window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => {
      if (!pointerInTriggerRef.current && !pointerInPanelRef.current && !focusedRef.current && !pinnedRef.current) {
        close();
      }
    }, CLOSE_DELAY);
  }, [close]);

  const onPointerEnter = useCallback(
    (e: PointerEvent<HTMLElement>) => {
      if (e.pointerType !== "mouse") return;
      const el = e.currentTarget;
      triggerElRef.current = el;
      pointerInTriggerRef.current = true;
      window.clearTimeout(closeTimer.current);
      if (pointerDismissedRef.current) return;
      const delay = Date.now() - lastClosedAt < WARM_WINDOW ? WARM_DELAY : OPEN_DELAY;
      window.clearTimeout(openTimer.current);
      openTimer.current = window.setTimeout(() => {
        if (el.isConnected && el.matches(":hover") && !pointerDismissedRef.current) {
          openAt(el.getBoundingClientRect());
        }
      }, delay);
    },
    [openAt],
  );

  const onPointerLeave = useCallback(
    (e: PointerEvent<HTMLElement>) => {
      if (e.pointerType !== "mouse") return;
      pointerInTriggerRef.current = false;
      pointerDismissedRef.current = false;
      window.clearTimeout(openTimer.current);
      if (!focusedRef.current && !pinnedRef.current) {
        scheduleClose();
      }
    },
    [scheduleClose],
  );

  const onPointerDown = useCallback(() => {
    close();
  }, [close]);

  const onFocus = useCallback(
    (e: FocusEvent<HTMLElement>) => {
      const el = e.currentTarget;
      if (!matchesFocusVisible(el)) return;
      triggerElRef.current = el;
      focusedRef.current = true;
      window.clearTimeout(closeTimer.current);
      if (focusDismissedRef.current) return;
      window.clearTimeout(openTimer.current);
      openTimer.current = window.setTimeout(() => {
        if (el.isConnected && document.activeElement === el && !focusDismissedRef.current) {
          openAt(el.getBoundingClientRect());
        }
      }, FOCUS_DELAY);
    },
    [openAt],
  );

  const onBlur = useCallback(
    (e: FocusEvent<HTMLElement>) => {
      focusedRef.current = false;
      focusDismissedRef.current = false;
      window.clearTimeout(openTimer.current);
      const related = e.relatedTarget;
      if (
        related instanceof Node &&
        (e.currentTarget.contains(related) || panelElRef.current?.contains(related))
      ) {
        return;
      }
      if (!pointerInTriggerRef.current && !pointerInPanelRef.current && !pinnedRef.current) {
        close();
      }
    },
    [close],
  );

  const onPanelPointerEnter = useCallback((e: PointerEvent<HTMLElement>) => {
    if (e.pointerType !== "mouse") return;
    pointerInPanelRef.current = true;
    window.clearTimeout(closeTimer.current);
  }, []);

  const onPanelPointerLeave = useCallback(
    (e: PointerEvent<HTMLElement>) => {
      if (e.pointerType !== "mouse") return;
      pointerInPanelRef.current = false;
      if (!pointerInTriggerRef.current && !focusedRef.current && !pinnedRef.current) {
        scheduleClose();
      }
    },
    [scheduleClose],
  );

  const setPanelRef = useCallback<RefCallback<HTMLDivElement>>((node) => {
    panelElRef.current = node;
  }, []);

  const toggle = useCallback(
    (anchorEl: HTMLElement | null, controlEl?: HTMLElement | null) => {
      if (!anchorEl) return;
      toggleElRef.current = controlEl ?? null;
      if (anchor) {
        close();
        return;
      }
      triggerElRef.current = anchorEl;
      pointerDismissedRef.current = false;
      focusDismissedRef.current = false;
      pinnedRef.current = true;
      clearTimers();
      openAt(anchorEl.getBoundingClientRect());
    },
    [anchor, clearTimers, close, openAt],
  );

  // Anything that moves the anchor (scroll, resize), Escape, window blur, or tapping outside dismisses.
  useEffect(() => {
    if (!anchor) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (pointerInTriggerRef.current || pointerInPanelRef.current) pointerDismissedRef.current = true;
        if (focusedRef.current) focusDismissedRef.current = true;
        close();
      }
    };
    const onOutsidePointerDown = (e: globalThis.PointerEvent) => {
      const target = e.target;
      if (!(target instanceof Node)) return;
      if (
        panelElRef.current?.contains(target) ||
        triggerElRef.current?.contains(target) ||
        toggleElRef.current?.contains(target)
      ) {
        return;
      }
      close();
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onOutsidePointerDown, true);
    window.addEventListener("scroll", close, { capture: true, passive: true });
    window.addEventListener("resize", close);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onOutsidePointerDown, true);
      window.removeEventListener("scroll", close, { capture: true });
      window.removeEventListener("resize", close);
      window.removeEventListener("blur", close);
    };
  }, [anchor, close]);

  useEffect(
    () => () => {
      clearTimers();
      if (activeClose === close) activeClose = null;
    },
    [clearTimers, close],
  );

  const open = Boolean(anchor);
  const describedBy = open ? panelId : undefined;

  const pointerTrigger = {
    onPointerEnter,
    onPointerLeave,
    onPointerDown,
  };

  const focusTrigger = {
    onFocus,
    onBlur,
    "aria-describedby": describedBy,
  };

  const trigger = {
    ...pointerTrigger,
    ...focusTrigger,
  };

  const panelProps: HoverPanelProps = {
    id: panelId,
    role: "tooltip",
    ref: setPanelRef,
    onPointerEnter: onPanelPointerEnter,
    onPointerLeave: onPanelPointerLeave,
  };

  return { anchor, open, close, toggle, trigger, pointerTrigger, focusTrigger, panelProps };
}

export function useAnimeHoverCard(media: HoverMedia) {
  const { anchor, trigger, pointerTrigger, focusTrigger, panelProps } = useHoverAnchor();
  return {
    trigger,
    pointerTrigger,
    focusTrigger,
    card: anchor ? <AnimeHoverPanel media={media} anchor={anchor} panelProps={panelProps} /> : null,
  };
}

export type PlacementSide = "right" | "left" | "overlap";

/** Place a fixed panel beside `anchor` (right, else left, else below/above), kept on screen. */
export function placeBeside(el: HTMLElement, anchor: DOMRect, width: number): PlacementSide {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const effectiveWidth = Math.min(width, vw - MARGIN * 2);
  const h = el.offsetHeight;
  let side: PlacementSide = "right";
  let left = anchor.right + GAP;
  if (left + effectiveWidth > vw - MARGIN) {
    left = anchor.left - GAP - effectiveWidth;
    side = "left";
  }
  let top = Math.min(Math.max(MARGIN, anchor.top), Math.max(MARGIN, vh - h - MARGIN));
  if (left < MARGIN) {
    left = Math.min(vw - effectiveWidth - MARGIN, Math.max(MARGIN, anchor.left));
    side = "overlap";
    const below = anchor.bottom + GAP;
    const above = anchor.top - GAP - h;
    if (below + h <= vh - MARGIN) top = below;
    else if (above >= MARGIN) top = above;
  }
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
  el.style.visibility = "visible";
  return side;
}

/**
 * Shared floating preview wrapper: portals to `document.body`, positions beside `anchor`,
 * renders an invisible 10px pointer bridge across `GAP`, and exposes tooltip semantics.
 */
export function FloatingPreview({
  anchor,
  width,
  panelProps,
  children,
  className,
}: {
  anchor: DOMRect;
  width: number;
  panelProps: HoverPanelProps;
  children: ReactNode;
  className?: string;
}) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const [side, setSide] = useState<PlacementSide>("right");

  const setRef = useCallback(
    (node: HTMLDivElement | null) => {
      wrapperRef.current = node;
      panelProps.ref(node);
    },
    [panelProps],
  );

  useLayoutEffect(() => {
    if (!wrapperRef.current) return;
    const nextSide = placeBeside(wrapperRef.current, anchor, width);
    setSide((prev) => (prev === nextSide ? prev : nextSide));
  });

  return createPortal(
    <div
      id={panelProps.id}
      role={panelProps.role}
      ref={setRef}
      onPointerEnter={panelProps.onPointerEnter}
      onPointerLeave={panelProps.onPointerLeave}
      className="toki-step-in fixed z-50"
      style={{ width, maxWidth: `calc(100vw - ${MARGIN * 2}px)`, visibility: "hidden", left: 0, top: 0 }}
    >
      {side !== "overlap" ? (
        <div
          aria-hidden
          className="absolute inset-y-0"
          style={side === "right" ? { left: -GAP, width: GAP } : { right: -GAP, width: GAP }}
        />
      ) : null}
      <div
        className={cn(
          "overflow-hidden rounded-lg border border-border bg-surface shadow-2xl shadow-black/50",
          className,
        )}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}

/** True when `media` already carries every extra field the hover panel renders. */
export function hasCompletePreview(media: HoverMedia): boolean {
  return (
    media.description !== undefined &&
    media.studios !== undefined &&
    media.bannerImage !== undefined &&
    media.genres !== undefined
  );
}

function AnimeHoverPanel({
  media: base,
  anchor,
  panelProps,
}: {
  media: HoverMedia;
  anchor: DOMRect;
  panelProps: HoverPanelProps;
}) {
  const { token } = useAuth();
  const queryClient = useQueryClient();
  const cachedDetail = queryClient.getQueryData<Media>(["anilist", "media", base.id]);
  const needsPreview = !cachedDetail && !hasCompletePreview(base);
  const preview = useQuery({
    queryKey: ["anilist", "media-preview", base.id],
    queryFn: () => fetchMediaPreviewById(token, base.id),
    enabled: needsPreview,
    staleTime: 10 * 60_000,
    gcTime: 15 * 60_000,
    retry: false,
  });
  const m: HoverMedia = cachedDetail ?? preview.data ?? base;
  const entry = useListedMap().get(base.id);

  const title = mediaDisplayTitle(m);
  const altTitle = [m.title.romaji, m.title.native].find((t) => t && t !== title);
  const studio = m.studios?.nodes[0]?.name;
  const synopsis = cleanDescription(m.description);
  const next = m.nextAiringEpisode;
  const score = entry ? userScore10(entry) : null;
  const meta = [
    m.format?.replace(/_/g, " "),
    m.season && m.seasonYear ? seasonLabel(m.season, m.seasonYear) : m.seasonYear,
    m.episodes ? `${m.episodes} eps` : null,
    m.duration ? `${m.duration} min` : null,
  ].filter(Boolean);

  return (
    <FloatingPreview anchor={anchor} width={CARD_WIDTH} panelProps={panelProps}>
      {m.bannerImage ? (
        <div className="relative h-20 bg-surface-active">
          <Img src={m.bannerImage} className="h-full w-full object-cover" />
          <div className="absolute inset-0 bg-gradient-to-t from-surface to-transparent" />
        </div>
      ) : null}

      <div className={cn("space-y-2.5 p-3.5", m.bannerImage && "-mt-8 relative")}>
        <div className="flex gap-3">
          <Cover entry={{ media: m }} size="medium" className="h-[72px] w-12 shrink-0 rounded-md ring-1 ring-border" />
          <div className="min-w-0 flex-1 space-y-1 self-end">
            <div className="line-clamp-2 text-sm font-semibold leading-snug text-text">{title}</div>
            {altTitle ? <div className="truncate text-[11px] text-text-muted">{altTitle}</div> : null}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] tabular-nums text-text-secondary">
          {m.status ? (
            <span
              className={cn(
                "rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide",
                m.status === "RELEASING" ? "bg-accent/15 text-accent" : "bg-info/15 text-info",
              )}
            >
              {mediaStatusLabel(m.status)}
            </span>
          ) : null}
          {m.averageScore ? (
            <span>
              <span className="text-accent">★</span> {(m.averageScore / 10).toFixed(1)}
            </span>
          ) : null}
          {next?.episode && next.timeUntilAiring != null ? (
            <span>
              Ep {next.episode} in {formatTimeUntil(next.timeUntilAiring)}
            </span>
          ) : null}
        </div>

        {meta.length || studio ? (
          <div className="space-y-0.5 text-[11px] tabular-nums text-text-muted">
            {meta.length ? <div className="truncate">{meta.join(" · ")}</div> : null}
            {studio ? <div className="truncate text-text-secondary">{studio}</div> : null}
          </div>
        ) : null}

        {synopsis ? (
          <p className="line-clamp-4 text-xs leading-relaxed text-text-secondary">{synopsis}</p>
        ) : preview.isLoading ? (
          <div className="space-y-1.5" aria-hidden>
            <div className="h-2.5 w-full animate-pulse rounded bg-surface-active" />
            <div className="h-2.5 w-11/12 animate-pulse rounded bg-surface-active" />
            <div className="h-2.5 w-3/5 animate-pulse rounded bg-surface-active" />
          </div>
        ) : null}

        {m.genres?.length ? (
          <div className="flex flex-wrap gap-1">
            {m.genres.slice(0, 4).map((g) => (
              <span key={g} className="rounded bg-surface-active px-1.5 py-0.5 text-[11px] text-text-secondary">
                {g}
              </span>
            ))}
          </div>
        ) : null}

        {entry ? (
          <div className="flex items-center justify-between gap-2 border-t border-border pt-2.5 text-[11px]">
            <StatusLabel status={entry.status} />
            <span className="flex items-center gap-2 tabular-nums text-text-muted">
              {entry.progress > 0 ? <span>{episodeText(entry)}</span> : null}
              {score != null ? (
                <span className="text-text-secondary">
                  <span className="text-accent">★</span> {formatScore(score)}
                </span>
              ) : null}
            </span>
          </div>
        ) : null}
      </div>
    </FloatingPreview>
  );
}
