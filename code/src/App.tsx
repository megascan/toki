import { QueryClient } from "@tanstack/react-query";
import { PersistQueryClientProvider } from "@tanstack/react-query-persist-client";
import {
  Navigate,
  Outlet,
  RouterProvider,
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  useNavigate,
  useRouterState,
  useSearch,
} from "@tanstack/react-router";
import { Suspense, lazy, useEffect, useRef, useState } from "react";
import { ServerProfilesSync } from "@/components/ServerProfilesSync";
import { RemoteGate } from "@/components/RemoteGate";
import { inTauri } from "@/lib/secrets";
import { AuthProvider, useAuth } from "@/lib/auth-context";
import { useRouteTitle } from "@/lib/document-title";
import { parseDeepLinkOAuthCallback } from "@/lib/anilist/auth";
import { usePrefs } from "@/lib/prefs";
import { isLocalProfile } from "@/lib/profiles";
import {
  QUERY_CACHE_BUSTER,
  QUERY_CACHE_MAX_AGE,
  configurePersistedQueries,
  queryPersister,
  shouldPersistQuery,
} from "@/lib/query-cache";
import { shouldPromptThisSession } from "@/lib/setup";
import { parseBrowseFilters } from "@/lib/anilist/browse";
import {
  parseLibrarySearch,
  parseSettingsSearch,
  parseSetupSearch,
} from "@/lib/route-search";
import "./index.css";

const AppShell = lazy(() =>
  import("@/components/AppShell").then((m) => ({ default: m.AppShell })),
);
const OnboardingPage = lazy(() =>
  import("@/pages/onboarding/OnboardingPage").then((m) => ({ default: m.OnboardingPage })),
);
const ProfilesPage = lazy(() =>
  import("@/pages/ProfilesPage").then((m) => ({ default: m.ProfilesPage })),
);
const SetupPage = lazy(() =>
  import("@/pages/onboarding/SetupPage").then((m) => ({ default: m.SetupPage })),
);

const HomePage = lazyRouteComponent(() => import("@/pages/HomePage"), "HomePage");
const ForYouPage = lazyRouteComponent(() => import("@/pages/ForYouPage"), "ForYouPage");
const LibraryPage = lazyRouteComponent(() => import("@/pages/LibraryPage"), "LibraryPage");
const SearchPage = lazyRouteComponent(() => import("@/pages/SearchPage"), "SearchPage");
const SettingsPage = lazyRouteComponent(() => import("@/pages/SettingsPage"), "SettingsPage");
const MediaPage = lazyRouteComponent(() => import("@/pages/MediaPage"), "MediaPage");

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
    },
  },
});
configurePersistedQueries(queryClient);

const persistOptions = {
  persister: queryPersister,
  maxAge: QUERY_CACHE_MAX_AGE,
  buster: QUERY_CACHE_BUSTER,
  dehydrateOptions: { shouldDehydrateQuery: shouldPersistQuery },
};

function DeepLinkBridge() {
  const { ingestOAuthCallback } = useAuth();

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;

    void (async () => {
      try {
        const { onOpenUrl, getCurrent } = await import("@tauri-apps/plugin-deep-link");
        const handle = async (urls: string[]) => {
          for (const url of urls) {
            if (parseDeepLinkOAuthCallback(url)) {
              await ingestOAuthCallback(url, { source: "deep-link" });
            }
          }
        };
        const current = await getCurrent();
        if (!cancelled && current?.length) await handle(current);
        const stop = await onOpenUrl((urls) => {
          void handle(urls);
        });
        if (cancelled) stop();
        else unlisten = stop;
      } catch {
        // Browser-only Vite: deep links unavailable.
      }
    })();

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [ingestOAuthCallback]);

  return null;
}

function Starting() {
  return (
    <div className="flex h-full items-center justify-center text-sm text-text-muted">
      Starting…
    </div>
  );
}

function AuthedLayout() {
  const { signedIn, ready, profiles, activeProfile } = useAuth();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  // Titles are formatted at render time from prefs; remount the signed-in UI
  // when the title language changes so every title re-renders.
  const { titleLanguage } = usePrefs();

  if (!ready) return <Starting />;

  // Nobody picked yet (several people use this Toki) or their sign-in expired.
  if (!signedIn) {
    return profiles.length ? <Navigate to="/profiles" /> : <Navigate to="/login" />;
  }

  // A release added setup steps this user hasn't done → catch-up flow (once per
  // session, so backing out of it can't loop; "Not now" snoozes for a week).
  // (Not while already at /setup: this layout can render once more mid-navigation.)
  if (pathname !== "/setup" && shouldPromptThisSession()) {
    return <Navigate to="/setup" search={{ from: pathname }} replace />;
  }

  // Remount per profile too: the whole signed-in UI belongs to one person.
  return (
    <Suspense fallback={<Starting />}>
      <AppShell key={`${activeProfile?.id}:${titleLanguage}`}>
        <Outlet />
      </AppShell>
    </Suspense>
  );
}

/** First run: nobody has a profile on this Toki yet. */
function LoginGate() {
  const { signedIn, ready, profiles } = useAuth();
  const navigate = useNavigate();
  // Decided once, on first ready: did this visit start with no profiles? If so,
  // keep the onboarding mounted after sign-in so it can show its "You're in"
  // step — and don't swap in the spinner while the new token's Viewer query loads.
  const flowActive = useRef<boolean | null>(null);
  if (ready && flowActive.current === null) flowActive.current = !signedIn && !profiles.length;

  if (flowActive.current === null) return <Starting />;
  if (!flowActive.current) return <Navigate to={signedIn ? "/" : "/profiles"} />;
  return (
    <Suspense fallback={<Starting />}>
      <OnboardingPage onFinish={() => void navigate({ to: "/" })} />
    </Suspense>
  );
}

function ProfilesGate() {
  const { ready, profiles } = useAuth();
  if (!ready) return <Starting />;
  if (!profiles.length) return <Navigate to="/login" />;
  return (
    <Suspense fallback={<Starting />}>
      <ProfilesPage />
    </Suspense>
  );
}

type AddProfileSearch = { reauth?: number; resetPin?: boolean; upgrade?: number };

function parseAddProfileSearch(search: Record<string, unknown>): AddProfileSearch {
  const id = Number(search.reauth);
  const reauth = Number.isInteger(id) && id > 0 ? id : undefined;
  const resetPin = search.resetPin === true || search.resetPin === "1" || search.resetPin === "true";
  // Local profiles (negative ids) moving to AniList.
  const from = Number(search.upgrade);
  const upgrade = Number.isInteger(from) && from < 0 ? from : undefined;
  return { reauth, resetPin: reauth && resetPin ? true : undefined, upgrade };
}

/** Another person joins (or an expired profile signs back in, or a local profile moves to AniList). */
function AddProfileGate() {
  const { ready, profiles } = useAuth();
  const { reauth, resetPin, upgrade } = useSearch({ from: "/profiles/add" });
  const navigate = useNavigate();
  // Fixed for this visit — the profile's name may refresh after sign-in.
  const [reauthName] = useState(() => profiles.find((p) => p.id === reauth)?.name);
  const [upgradeName] = useState(() => profiles.find((p) => p.id === upgrade && isLocalProfile(p))?.name);
  // Once the flow is up, keep it mounted while the new sign-in's Viewer loads.
  const started = useRef(false);
  if (ready) started.current = true;
  if (!started.current) return <Starting />;
  const toPicker = () => void navigate({ to: "/profiles" });
  return (
    <Suspense fallback={<Starting />}>
      <OnboardingPage
        onFinish={() => void navigate({ to: "/" })}
        mode={
          upgrade && upgradeName
            ? {
                kind: "upgrade",
                fromId: upgrade,
                name: upgradeName,
                onCancel: () => void navigate({ to: "/settings", search: { tab: "account" } }),
              }
            : reauth && reauthName
              ? { kind: "reauth", id: reauth, name: reauthName, resetPin: Boolean(resetPin), onCancel: toPicker }
              : { kind: "add-profile", onCancel: toPicker }
        }
      />
    </Suspense>
  );
}

function RootLayout() {
  useRouteTitle();
  return (
    <>
      <DeepLinkBridge />
      {inTauri() ? <ServerProfilesSync /> : null}
      <Outlet />
    </>
  );
}

const rootRoute = createRootRoute({
  component: RootLayout,
});

/** Setup catch-up / replay: signed-in only, full-screen like onboarding. */
function SetupGate() {
  const { signedIn, ready, profiles } = useAuth();
  if (!ready) return <Starting />;
  if (!signedIn) return <Navigate to={profiles.length ? "/profiles" : "/login"} />;
  return (
    <Suspense fallback={<Starting />}>
      <SetupPage />
    </Suspense>
  );
}

const setupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/setup",
  staticData: { title: "Setup" },
  validateSearch: parseSetupSearch,
  component: SetupGate,
});

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/login",
  staticData: { title: "Sign in" },
  component: LoginGate,
});

const profilesRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/profiles",
  staticData: { title: "Profiles" },
  component: ProfilesGate,
});

const addProfileRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/profiles/add",
  staticData: { title: "Add profile" },
  validateSearch: parseAddProfileSearch,
  component: AddProfileGate,
});

const authedRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: "authed",
  component: AuthedLayout,
});

const homeRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: "/",
  staticData: { title: "Home" },
  component: HomePage,
});

const forYouRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: "/for-you",
  staticData: { title: "For you" },
  component: ForYouPage,
});

const libraryRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: "/library",
  staticData: { title: "Library" },
  validateSearch: parseLibrarySearch,
  component: LibraryPage,
});

const searchRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: "/search",
  staticData: { title: "Browse" },
  validateSearch: parseBrowseFilters,
  component: SearchPage,
});

const settingsRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: "/settings",
  staticData: { title: "Settings" },
  validateSearch: parseSettingsSearch,
  component: SettingsPage,
});

const mediaRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: "/media/$id",
  staticData: { title: "Show" },
  component: MediaPage,
});

const routeTree = rootRoute.addChildren([
  loginRoute,
  setupRoute,
  profilesRoute,
  addProfileRoute,
  authedRoute.addChildren([homeRoute, forYouRoute, libraryRoute, searchRoute, settingsRoute, mediaRoute]),
]);

const router = createRouter({ routeTree, defaultPendingComponent: Starting });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

export default function App() {
  return (
    <PersistQueryClientProvider client={queryClient} persistOptions={persistOptions}>
      <RemoteGate>
        <AuthProvider>
          <RouterProvider router={router} />
        </AuthProvider>
      </RemoteGate>
    </PersistQueryClientProvider>
  );
}
