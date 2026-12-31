import { Link, useCanGoBack, useRouter, useRouterState } from "@tanstack/react-router";
import {
  ChevronLeft,
  ChevronRight,
  Compass,
  House,
  Library,
  PanelLeft,
  Settings,
  Sparkles,
  Users,
  type LucideIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import tokiMark from "@/assets/toki.svg";
import { Cover, NewBadge, ProgressBar } from "@/components/anime";
import { useAnimeHoverCard } from "@/components/AnimeHoverCard";
import { AnimeMenuHost, animeTarget } from "@/components/AnimeMenu";
import { CodecSetupModal } from "@/components/CodecSetupModal";
import { LiveAnnouncer } from "@/components/a11y";
import { Toaster } from "@/components/Toaster";
import { Img } from "@/components/Img";
import { QuickSearch } from "@/components/QuickSearch";
import { mediaDisplayTitle } from "@/lib/anilist/api";
import { continueOrder, newEpisodes, progressRatio } from "@/lib/anilist/derive";
import { useAllEntries } from "@/lib/anilist/hooks";
import type { MediaListEntry } from "@/lib/anilist/types";
import { useAuth } from "@/lib/auth-context";
import { useAutoScan, useVisiblePicks } from "@/lib/discover/hooks";
import { useMediaQuery } from "@/lib/media-query";
import { cn } from "@/lib/utils";

/**
 * Desktop shell (design.md §8, §20). The window frame is the nav colour; the
 * page sits in an inset panel beside a sidebar that animates between a 240px
 * labelled column and a 64px icon rail (user toggle, forced below `lg`).
 * Everything inside the rail is left-anchored so collapsing only clips labels —
 * icons never jump. `main` is a size container so pages lay out against the
 * space they actually get, not the window width.
 *
 * On a phone (server mode, lib/remote.ts) the sidebar becomes a bottom tab
 * bar and the page runs edge to edge, clear of the notch and home indicator.
 */
export function AppShell({ children }: { children: ReactNode }) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const narrow = useMediaQuery("(max-width: 1023px)");
  const phone = useMediaQuery("(max-width: 639px)");
  const overlay = narrow && !phone;
  const [pinnedCollapsed, setPinnedCollapsed] = useStoredFlag("toki.sidebar.collapsed");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const asideRef = useRef<HTMLElement>(null);
  const toggleButtonRef = useRef<HTMLButtonElement>(null);

  const collapsed = overlay ? !drawerOpen : pinnedCollapsed;

  const closeDrawer = useCallback((restoreFocus = false) => {
    setDrawerOpen(false);
    if (restoreFocus) {
      window.requestAnimationFrame(() => toggleButtonRef.current?.focus());
    }
  }, []);

  const toggleSidebar = useCallback(() => {
    if (phone) return;
    if (overlay) {
      setDrawerOpen((open) => {
        const next = !open;
        if (!next) {
          window.requestAnimationFrame(() => toggleButtonRef.current?.focus());
        }
        return next;
      });
      return;
    }
    setPinnedCollapsed((v) => !v);
  }, [overlay, phone, setPinnedCollapsed]);

  // Reset the temporary narrow drawer when leaving the narrow breakpoint or navigating.
  useEffect(() => {
    if (!overlay) setDrawerOpen(false);
  }, [overlay]);

  useEffect(() => {
    setDrawerOpen(false);
  }, [pathname]);

  // Narrow overlay drawer: move focus into the drawer on open, dismiss on Escape or focus leaving.
  useEffect(() => {
    if (!overlay || !drawerOpen) return;
    asideRef.current?.focus();

    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        closeDrawer(true);
      }
    }

    function onFocusIn(e: FocusEvent) {
      const target = e.target as Node | null;
      if (target && asideRef.current && !asideRef.current.contains(target)) {
        setDrawerOpen(false);
      }
    }

    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("focusin", onFocusIn);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusin", onFocusIn);
    };
  }, [overlay, drawerOpen, closeDrawer]);

  useShortcuts(toggleSidebar);
  useAutoScan();

  return (
    <div className="relative flex h-full min-h-0 bg-nav text-text">
      <a
        href="#main-content"
        onClick={(e) => {
          e.preventDefault();
          document.getElementById("main-content")?.focus();
        }}
        className="sr-only focus-visible:not-sr-only focus-visible:fixed focus-visible:left-3 focus-visible:top-2.5 focus-visible:z-[80] focus-visible:inline-flex focus-visible:items-center focus-visible:rounded-full focus-visible:border focus-visible:border-border focus-visible:bg-surface focus-visible:px-3.5 focus-visible:py-1.5 focus-visible:text-xs focus-visible:font-semibold focus-visible:tracking-tight focus-visible:text-text focus-visible:shadow-[0_0_14px_rgba(248,73,130,0.45),0_8px_20px_rgba(0,0,0,0.55)] hover:bg-surface-hover"
      >
        Skip to main content
      </a>
      {overlay ? <div className="w-16 shrink-0" aria-hidden /> : null}
      {overlay && drawerOpen ? (
        <div
          aria-hidden="true"
          onClick={() => closeDrawer(true)}
          className="fixed inset-0 z-30 bg-black/50 transition-opacity duration-200 motion-reduce:transition-none"
        />
      ) : null}
      {phone ? null : <Sidebar collapsed={collapsed} overlay={overlay} asideRef={asideRef} />}
      <div className={cn("flex min-w-0 flex-1 flex-col", phone ? "pt-[env(safe-area-inset-top)]" : "pb-2 pr-2")}>
        <Toolbar
          canToggle={!phone}
          collapsed={collapsed}
          onToggle={toggleSidebar}
          toggleRef={toggleButtonRef}
          compact={phone}
        />
        <main
          id="main-content"
          tabIndex={-1}
          className={cn(
            "@container flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden border-border bg-bg focus:outline-none",
            phone ? "border-t" : "rounded-lg border",
          )}
        >
          <div key={pathname} className="toki-page-in flex min-h-0 flex-1 flex-col">
            {children}
          </div>
        </main>
        {phone ? <TabBar /> : null}
      </div>
      <CodecSetupModal />
      <AnimeMenuHost phone={phone} />
      <Toaster phone={phone} />
      <LiveAnnouncer />
    </div>
  );
}

// ─── Hooks ──────────────────────────────────────────────────────────────────

function useStoredFlag(key: string) {
  const [value, setValue] = useState(() => localStorage.getItem(key) === "1");
  useEffect(() => {
    localStorage.setItem(key, value ? "1" : "0");
  }, [key, value]);
  return [value, setValue] as const;
}

/**
 * Ctrl/⌘+B toggles the sidebar; Alt+←/→ walk history like any desktop app.
 * (Ctrl/⌘+K belongs to the toolbar search — QuickSearch.)
 */
function useShortcuts(toggleSidebar: () => void) {
  const router = useRouter();
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "b") {
        e.preventDefault();
        toggleSidebar();
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        e.preventDefault();
        if (e.key === "ArrowLeft") router.history.back();
        else router.history.forward();
        return;
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [router, toggleSidebar]);
}

// ─── Toolbar ────────────────────────────────────────────────────────────────

function Toolbar({
  canToggle,
  collapsed,
  onToggle,
  toggleRef,
  compact,
}: {
  canToggle: boolean;
  collapsed: boolean;
  onToggle: () => void;
  toggleRef?: Ref<HTMLButtonElement>;
  /** Phone: just Back and the search field. */
  compact?: boolean;
}) {
  const router = useRouter();
  const canGoBack = useCanGoBack();

  return (
    <div
      className={cn(
        "toki-chrome grid h-12 shrink-0 items-center gap-3",
        compact ? "grid-cols-[auto_minmax(0,1fr)] pl-1 pr-3" : "grid-cols-[1fr_minmax(0,36rem)_1fr]",
      )}
    >
      <div className="flex items-center gap-0.5">
        {canToggle && !compact ? (
          <ToolbarButton
            label={collapsed ? "Expand sidebar (Ctrl+B)" : "Collapse sidebar (Ctrl+B)"}
            onClick={onToggle}
            icon={PanelLeft}
            ariaExpanded={!collapsed}
            ariaControls="app-sidebar"
            active={!collapsed}
            buttonRef={toggleRef}
          />
        ) : null}
        <ToolbarButton
          label="Back (Alt+←)"
          onClick={() => router.history.back()}
          icon={ChevronLeft}
          disabled={!canGoBack}
        />
        {compact ? null : (
          <ToolbarButton label="Forward (Alt+→)" onClick={() => router.history.forward()} icon={ChevronRight} />
        )}
      </div>

      <QuickSearch compact={compact} />

      {compact ? null : <div />}
    </div>
  );
}

function ToolbarButton({
  label,
  icon: Icon,
  onClick,
  disabled,
  ariaExpanded,
  ariaControls,
  active,
  buttonRef,
}: {
  label: string;
  icon: LucideIcon;
  onClick: () => void;
  disabled?: boolean;
  ariaExpanded?: boolean;
  ariaControls?: string;
  active?: boolean;
  buttonRef?: Ref<HTMLButtonElement>;
}) {
  return (
    <button
      ref={buttonRef}
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={label}
      aria-label={label}
      aria-expanded={ariaExpanded}
      aria-controls={ariaControls}
      className={cn(
        "flex size-8 items-center justify-center rounded-md transition-colors duration-150 hover:bg-surface-hover hover:text-text disabled:pointer-events-none disabled:opacity-35 pointer-coarse:size-11",
        active ? "bg-surface-hover text-text ring-1 ring-border" : "text-text-muted",
      )}
    >
      <Icon className="size-[18px]" aria-hidden />
    </button>
  );
}

// ─── Tab bar (phone) ────────────────────────────────────────────────────────

const TAB_NAV = [
  { to: "/", label: "Home", icon: House, exact: true },
  { to: "/for-you", label: "For you", icon: Sparkles, exact: false },
  { to: "/search", label: "Browse", icon: Compass, exact: false },
  { to: "/library", label: "Library", icon: Library, exact: false },
  { to: "/settings", label: "Settings", icon: Settings, exact: false },
] as const;

function TabBar() {
  const newPicks = useVisiblePicks().newCount;
  return (
    <nav
      aria-label="Main"
      className="toki-chrome grid shrink-0 grid-cols-5 border-t border-border bg-nav pb-[env(safe-area-inset-bottom)]"
    >
      {TAB_NAV.map(({ to, label, icon: Icon, exact }) => {
        const hasNew = to === "/for-you" && newPicks > 0;
        return (
          <Link
            key={to}
            to={to}
            activeOptions={{ exact, includeSearch: false }}
            aria-label={hasNew ? `${label}, ${newPicks} new` : undefined}
            className="flex h-14 flex-col items-center justify-center gap-1"
          >
            {({ isActive }) => (
              <>
                <span className="relative">
                  <Icon className={cn("size-5", isActive ? "text-accent" : "text-text-muted")} aria-hidden />
                  {hasNew ? (
                    <span
                      aria-hidden="true"
                      className="absolute -right-1.5 -top-1 size-2.5 rounded-full border-2 border-nav bg-accent"
                    />
                  ) : null}
                </span>
                <span className={cn("text-[11px] font-medium", isActive ? "text-accent" : "text-text-secondary")}>
                  {label}
                </span>
              </>
            )}
          </Link>
        );
      })}
    </nav>
  );
}

// ─── Sidebar ────────────────────────────────────────────────────────────────

const PRIMARY_NAV = [
  { to: "/", label: "Home", icon: House, exact: true },
  { to: "/for-you", label: "For you", icon: Sparkles },
  { to: "/search", label: "Browse", icon: Compass },
  { to: "/library", label: "Library", icon: Library },
] as const;

/** Item pitch for the sliding active indicator: h-9 (36px) + space-y-0.5 (2px). */
const NAV_PITCH = 38;

/** Labels fade with the width change so they never wrap mid-animation. */
function labelCls(collapsed: boolean) {
  return cn(
    "truncate whitespace-nowrap transition-opacity duration-200",
    collapsed ? "pointer-events-none opacity-0" : "opacity-100",
  );
}

function Sidebar({
  collapsed,
  overlay,
  asideRef,
}: {
  collapsed: boolean;
  overlay: boolean;
  asideRef?: Ref<HTMLElement>;
}) {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const newPicks = useVisiblePicks().newCount;
  const activeIndex = PRIMARY_NAV.findIndex((n) =>
    "exact" in n && n.exact ? pathname === n.to : pathname.startsWith(n.to),
  );

  return (
    <aside
      id="app-sidebar"
      ref={asideRef}
      tabIndex={overlay && !collapsed ? -1 : undefined}
      className={cn(
        "toki-chrome flex shrink-0 flex-col overflow-hidden bg-nav px-3 pb-3 transition-[width] duration-200 ease-[var(--ease-fluid)] focus:outline-none motion-reduce:transition-none",
        collapsed ? "w-16" : "w-60",
        overlay && "fixed inset-y-0 left-0 z-40",
        overlay && !collapsed && "border-r border-border shadow-[12px_0_32px_rgba(0,0,0,0.55),2px_0_8px_rgba(0,0,0,0.35)]",
      )}
      aria-label="Main"
    >
      <Link to="/" className="flex h-12 shrink-0 items-center gap-2.5 px-1.5" aria-label="Toki home">
        <img src={tokiMark} alt="" draggable={false} className="size-7 shrink-0" />
        <span className={cn("text-[17px] font-semibold tracking-tight text-text", labelCls(collapsed))}>Toki</span>
      </Link>

      <nav className="relative mt-2 space-y-0.5">
        <div
          aria-hidden
          className={cn(
            "absolute inset-x-0 top-0 h-9 rounded-md bg-accent/10 transition-[transform,opacity] duration-200 ease-[var(--ease-fluid)]",
            activeIndex < 0 && "opacity-0",
          )}
          style={{ transform: `translateY(${Math.max(0, activeIndex) * NAV_PITCH}px)` }}
        />
        {PRIMARY_NAV.map((n) => (
          <NavItem
            key={n.to}
            {...n}
            collapsed={collapsed}
            indicator
            badge={n.to === "/for-you" ? newPicks : 0}
          />
        ))}
      </nav>

      <WatchingList collapsed={collapsed} />

      <div className="mt-auto space-y-0.5 pt-3">
        <NavItem to="/settings" label="Settings" icon={Settings} collapsed={collapsed} />
        <UserRow collapsed={collapsed} />
      </div>
    </aside>
  );
}

function NavItem({
  to,
  label,
  icon: Icon,
  exact,
  collapsed,
  indicator,
  badge = 0,
}: {
  to: "/" | "/for-you" | "/search" | "/library" | "/settings";
  label: string;
  icon: LucideIcon;
  exact?: boolean;
  collapsed: boolean;
  /** Active background comes from the shared sliding pill instead of the item. */
  indicator?: boolean;
  /** "N new" count (For you); a dot on the collapsed rail. */
  badge?: number;
}) {
  const base =
    "relative flex h-9 items-center gap-3 rounded-md px-[11px] text-sm font-medium transition-colors duration-150";
  return (
    <Link
      to={to}
      title={collapsed ? label : undefined}
      aria-label={badge > 0 ? `${label}, ${badge} new` : label}
      activeOptions={exact ? { exact: true, includeSearch: false } : { includeSearch: false }}
      className={cn(base, "text-text-secondary hover:bg-surface-hover hover:text-text")}
      activeProps={{
        className: cn(base, "text-accent hover:text-accent", indicator ? "hover:bg-transparent" : "bg-accent/10 hover:bg-accent/10"),
      }}
    >
      {({ isActive }) => (
        <>
          <span className="relative shrink-0">
            <Icon
              className={cn("size-[18px] transition-colors duration-150", isActive ? "text-accent" : "text-text-muted")}
              aria-hidden
            />
            {badge > 0 ? (
              <span
                aria-hidden
                className={cn(
                  "absolute -right-1 -top-1 size-2.5 rounded-full border-2 border-nav bg-accent transition-opacity duration-200",
                  collapsed ? "opacity-100" : "opacity-0",
                )}
              />
            ) : null}
          </span>
          <span className={cn("flex-1", labelCls(collapsed))}>{label}</span>
          {badge > 0 ? (
            <span
              className={cn(
                "rounded bg-accent px-1.5 py-0.5 text-[10px] font-bold tabular-nums leading-none text-accent-fg",
                labelCls(collapsed),
              )}
            >
              {badge} new
            </span>
          ) : null}
        </>
      )}
    </Link>
  );
}

const SIDEBAR_WATCHING = 8;

/**
 * Live "what am I watching" list — the shortest path back into a show. Shows
 * you've started come first (new episodes on top); untouched ones after.
 */
function WatchingList({ collapsed }: { collapsed: boolean }) {
  const { all } = useAllEntries();
  const ordered = useMemo(() => {
    const rows = continueOrder(all);
    return [...rows.filter((e) => e.progress > 0), ...rows.filter((e) => e.progress === 0)];
  }, [all]);
  const watching = ordered.slice(0, SIDEBAR_WATCHING);
  const more = ordered.length - watching.length;
  if (!watching.length) return null;

  return (
    <section className="mt-6 flex min-h-0 flex-1 flex-col" aria-labelledby="sidebar-watching">
      <div className="relative mb-2 flex h-4 items-center justify-between px-2.5">
        <h2 id="sidebar-watching" className={cn("toki-section-title", labelCls(collapsed))}>
          Watching
          <span className="ml-1.5 font-normal tabular-nums">{ordered.length}</span>
        </h2>
        <Link
          to="/library"
          search={{ status: "CURRENT" }}
          tabIndex={collapsed ? -1 : undefined}
          aria-hidden={collapsed || undefined}
          className={cn("text-[11px] font-medium text-text-muted transition-colors hover:text-text", labelCls(collapsed))}
        >
          See all
        </Link>
        <div
          aria-hidden
          className={cn(
            "absolute inset-x-2 top-1/2 h-px bg-border transition-opacity duration-200",
            collapsed ? "opacity-100" : "opacity-0",
          )}
        />
      </div>
      <ul className="-mx-1 min-h-0 space-y-0.5 overflow-y-auto overflow-x-hidden px-1">
        {watching.map((entry) => (
          <WatchingItem key={entry.id} entry={entry} collapsed={collapsed} />
        ))}
        {more > 0 ? (
          <li className={labelCls(collapsed)} aria-hidden={collapsed || undefined}>
            <Link
              to="/library"
              search={{ status: "CURRENT" }}
              tabIndex={collapsed ? -1 : undefined}
              aria-hidden={collapsed || undefined}
              className="flex h-8 items-center rounded-md px-2.5 text-xs font-medium text-text-muted transition-colors hover:bg-surface-hover hover:text-text"
            >
              +{more} more in your library
            </Link>
          </li>
        ) : null}
      </ul>
    </section>
  );
}

/** One row; on the collapsed rail it's only the cover, so the hover card carries the title. */
function WatchingItem({ entry, collapsed }: { entry: MediaListEntry; collapsed: boolean }) {
  const fresh = newEpisodes(entry);
  const total = entry.media.episodes;
  const ratio = progressRatio(entry);
  const title = mediaDisplayTitle(entry.media);
  const progressText =
    entry.progress === 0 ? "Not started" : `Ep ${entry.progress}${total != null ? ` / ${total}` : ""}`;
  const collapsedLabel = `${title}, ${progressText}${fresh > 0 ? `, ${fresh} new` : ""}`;
  const hover = useAnimeHoverCard(entry.media);
  return (
    <li {...animeTarget(entry.media)}>
      <Link
        to="/media/$id"
        params={{ id: String(entry.media.id) }}
        aria-label={collapsed ? collapsedLabel : undefined}
        className="group flex items-center gap-2.5 rounded-md px-1.5 py-1.5 transition-colors duration-150 hover:bg-surface-hover"
        activeProps={{ className: "bg-surface-hover" }}
        {...hover.trigger}
      >
        <div className="relative shrink-0">
          <Cover
            entry={entry}
            size="medium"
            className="h-10 w-7 rounded transition-transform duration-150 group-hover:scale-[1.04]"
          />
          {fresh > 0 ? (
            <span
              aria-hidden
              className={cn(
                "absolute -right-1 -top-1 size-2.5 rounded-full border-2 border-nav bg-accent transition-opacity duration-200",
                collapsed ? "opacity-100" : "opacity-0",
              )}
            />
          ) : null}
        </div>
        <div className={cn("min-w-0 flex-1", labelCls(collapsed))}>
          <div className="flex items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-text">{title}</span>
            <NewBadge count={fresh} className="shrink-0" />
          </div>
          <div className="mt-1 flex items-center gap-2">
            <span className="shrink-0 text-[11px] tabular-nums text-text-muted">{progressText}</span>
            {ratio != null && entry.progress > 0 ? (
              <ProgressBar ratio={ratio} label={`${title} progress`} className="h-[3px] flex-1" />
            ) : null}
          </div>
        </div>
      </Link>
      {hover.card}
    </li>
  );
}

function UserRow({ collapsed }: { collapsed: boolean }) {
  const { viewer, profiles, isLocal } = useAuth();
  if (!viewer) return null;
  const kind = isLocal ? "On this computer" : "AniList";
  const avatar = viewer.avatar.medium ?? viewer.avatar.large;

  return (
    <div className="mt-2 flex items-center gap-2.5 border-t border-border px-1 pt-3">
      <Link to="/settings" title={collapsed ? `${viewer.name} · Settings` : undefined} className="shrink-0" aria-label="Account settings">
        {avatar ? (
          <Img src={avatar} fade={false} className="size-8 rounded-md object-cover" />
        ) : (
          <div
            className="flex size-8 items-center justify-center rounded-md bg-surface-active text-xs font-semibold uppercase text-text-secondary"
            aria-hidden
          >
            {viewer.name.slice(0, 1)}
          </div>
        )}
      </Link>
      <div className={cn("min-w-0 flex-1", labelCls(collapsed))}>
        <div className="truncate text-[13px] font-medium text-text">{viewer.name}</div>
        <div className="text-[11px] text-text-muted">{profiles.length > 1 ? `${kind} · ${profiles.length} profiles` : kind}</div>
      </div>
      <Link
        to="/profiles"
        tabIndex={collapsed ? -1 : undefined}
        aria-hidden={collapsed || undefined}
        className={cn(
          "flex size-8 shrink-0 items-center justify-center rounded-md text-text-muted transition-[color,background-color,opacity] duration-150 hover:bg-surface-hover hover:text-text",
          collapsed && "pointer-events-none opacity-0",
        )}
        aria-label="Switch profile"
        title="Switch profile"
      >
        <Users className="size-4" aria-hidden />
      </Link>
    </div>
  );
}
