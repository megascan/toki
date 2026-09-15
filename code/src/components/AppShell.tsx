import { Link, useRouterState } from "@tanstack/react-router";
import { BookOpen, LogOut, Search, Settings } from "lucide-react";
import type { ReactNode } from "react";
import { useAuth } from "@/lib/auth-context";
import { cn } from "@/lib/utils";

const nav = [
  { to: "/", label: "Home", icon: BookOpen },
  { to: "/search", label: "Search", icon: Search },
  { to: "/settings", label: "Settings", icon: Settings },
] as const;

export function AppShell({ children }: { children: ReactNode }) {
  const { viewer, logout } = useAuth();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const searchActive = pathname.startsWith("/search");

  return (
    <div className="flex h-full min-h-0 bg-bg text-text">
      {/* Icon rail — streaming-hub density, Toki tokens */}
      <aside
        className="flex w-14 shrink-0 flex-col items-center border-r border-border bg-nav py-3"
        aria-label="Main"
      >
        <Link
          to="/"
          className="mb-4 flex size-9 items-center justify-center rounded-md text-sm font-bold tracking-tight text-accent transition-colors hover:bg-surface-hover"
          aria-label="Toki home"
        >
          T
        </Link>

        <nav className="flex flex-1 flex-col items-center gap-1">
          {nav.map(({ to, label, icon: Icon }) => (
            <Link
              key={to}
              to={to}
              title={label}
              aria-label={label}
              className="flex size-10 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-surface-hover hover:text-text"
              activeProps={{
                className:
                  "flex size-10 items-center justify-center rounded-md bg-accent/10 text-accent",
              }}
              activeOptions={to === "/" ? { exact: true } : undefined}
            >
              <Icon className="size-5" aria-hidden />
            </Link>
          ))}
        </nav>

        {viewer ? (
          <div className="mt-auto flex flex-col items-center gap-2 border-t border-border pt-3">
            {viewer.avatar.medium || viewer.avatar.large ? (
              <img
                src={viewer.avatar.medium ?? viewer.avatar.large ?? undefined}
                alt=""
                className="size-8 rounded-md object-cover"
                title={viewer.name}
              />
            ) : (
              <div className="size-8 rounded-md bg-surface-active" title={viewer.name} />
            )}
            <button
              type="button"
              onClick={() => void logout()}
              className="flex size-9 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-surface-hover hover:text-text"
              aria-label="Log out"
            >
              <LogOut className="size-4" />
            </button>
          </div>
        ) : null}
      </aside>

      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* Top chrome: search jump */}
        <header className="flex h-12 shrink-0 items-center gap-3 border-b border-border bg-nav/80 px-4 backdrop-blur-sm">
          <Link
            to="/search"
            className={cn(
              "flex h-8 max-w-md flex-1 items-center gap-2 rounded-md border border-border bg-bg px-3 text-sm text-text-muted transition-colors hover:border-border hover:text-text-secondary",
              searchActive && "border-accent/40 text-text-secondary",
            )}
          >
            <Search className="size-3.5 shrink-0" aria-hidden />
            <span>Search anime…</span>
          </Link>
          <div className="ml-auto hidden text-xs text-text-muted sm:block">
            Track it. Watch it. Pace yourself.
          </div>
        </header>

        <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">{children}</main>
      </div>
    </div>
  );
}
