import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Navigate,
  Outlet,
  RouterProvider,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { useEffect } from "react";
import { AppShell } from "@/components/AppShell";
import { AuthProvider, useAuth } from "@/lib/auth-context";
import { parseOAuthCallback } from "@/lib/anilist/auth";
import { LibraryPage } from "@/pages/LibraryPage";
import { LoginPage } from "@/pages/LoginPage";
import { MediaPage } from "@/pages/MediaPage";
import { SearchPage } from "@/pages/SearchPage";
import { SettingsPage } from "@/pages/SettingsPage";
import "./index.css";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      refetchOnWindowFocus: false,
    },
  },
});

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
            if (parseOAuthCallback(url)) {
              await ingestOAuthCallback(url);
            }
          }
        };
        const current = await getCurrent();
        if (!cancelled && current?.length) await handle(current);
        unlisten = await onOpenUrl((urls) => {
          void handle(urls);
        });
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

function AuthedLayout() {
  const { token, ready } = useAuth();

  if (!ready) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-text-muted">
        Starting…
      </div>
    );
  }

  if (!token) {
    return <Navigate to="/login" />;
  }

  return (
    <AppShell>
      <Outlet />
    </AppShell>
  );
}

function LoginGate() {
  const { token, ready } = useAuth();
  if (!ready) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-text-muted">
        Starting…
      </div>
    );
  }
  if (token) return <Navigate to="/" />;
  return <LoginPage />;
}

const rootRoute = createRootRoute({
  component: () => (
    <>
      <DeepLinkBridge />
      <Outlet />
    </>
  ),
});

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/login",
  component: LoginGate,
});

const authedRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: "authed",
  component: AuthedLayout,
});

const libraryRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: "/",
  component: LibraryPage,
});

const searchRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: "/search",
  component: SearchPage,
});

const settingsRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: "/settings",
  component: SettingsPage,
});

const mediaRoute = createRoute({
  getParentRoute: () => authedRoute,
  path: "/media/$id",
  component: MediaPage,
});

const routeTree = rootRoute.addChildren([
  loginRoute,
  authedRoute.addChildren([libraryRoute, searchRoute, settingsRoute, mediaRoute]),
]);

const router = createRouter({ routeTree });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <AuthProvider>
        <RouterProvider router={router} />
      </AuthProvider>
    </QueryClientProvider>
  );
}
