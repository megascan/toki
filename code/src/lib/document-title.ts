import { useRouterState } from "@tanstack/react-router";
import { useEffect } from "react";

declare module "@tanstack/react-router" {
  interface StaticDataRouteOption {
    title?: string;
  }
}

export const APP_TITLE = "Toki";

let routeTitle: string | undefined;
let overrideTitle: string | null = null;

export function formatPageTitle(pageTitle?: string): string {
  const trimmed = pageTitle?.trim();
  return trimmed ? `${trimmed} · ${APP_TITLE}` : APP_TITLE;
}

function syncDocumentTitle() {
  document.title = formatPageTitle(overrideTitle ?? routeTitle);
}

/**
 * Keeps `document.title` in sync with the deepest matched route's `staticData.title`.
 * Mounted once at the root route so both authenticated and unauthenticated screens update.
 */
export function useRouteTitle() {
  const { pathname, title } = useRouterState({
    select: (s) => {
      let matchedTitle: string | undefined;
      for (let i = s.matches.length - 1; i >= 0; i--) {
        const t = s.matches[i].staticData?.title;
        if (t) {
          matchedTitle = t;
          break;
        }
      }
      return { pathname: s.location.pathname, title: matchedTitle };
    },
  });

  useEffect(() => {
    routeTitle = title;
    syncDocumentTitle();
  }, [pathname, title]);
}

/**
 * Overrides `document.title` for pages with async/dynamic titles (such as `/media/$id`).
 * Passing `undefined` falls back to the active route's static title.
 */
export function useDocumentTitle(pageTitle?: string) {
  useEffect(() => {
    overrideTitle = pageTitle?.trim() || null;
    syncDocumentTitle();
    return () => {
      overrideTitle = null;
      syncDocumentTitle();
    };
  }, [pageTitle]);
}
