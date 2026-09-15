import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  clearStoredToken,
  getClientId,
  getStoredToken,
  parseOAuthCallback,
  setClientId as persistClientId,
  setStoredToken,
} from "@/lib/anilist/auth";
import { AniListError } from "@/lib/anilist/client";
import { clearAllListCache } from "@/lib/anilist/list-cache";
import { fetchViewer } from "@/lib/anilist/api";
import type { Viewer } from "@/lib/anilist/types";

type AuthState = {
  token: string | null;
  clientId: string | null;
  viewer: Viewer | null;
  viewerError: Error | null;
  ready: boolean;
  setToken: (token: string) => Promise<void>;
  logout: () => Promise<void>;
  saveClientId: (clientId: string) => Promise<void>;
  ingestOAuthCallback: (raw: string) => Promise<boolean>;
};

const AuthContext = createContext<AuthState | null>(null);

function isAuthFailure(err: unknown): boolean {
  if (err instanceof AniListError) {
    if (err.status === 401 || err.status === 403) return true;
    const m = err.message.toLowerCase();
    return m.includes("unauthorized") || m.includes("invalid token") || m.includes("not logged in");
  }
  if (err instanceof Error) {
    const m = err.message.toLowerCase();
    return m.includes("unauthorized") || m.includes("401");
  }
  return false;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [token, setTokenState] = useState<string | null>(null);
  const [clientId, setClientIdState] = useState<string | null>(null);
  const [bootstrapped, setBootstrapped] = useState(false);
  const queryClient = useQueryClient();
  const logoutOnce = useRef(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const [storedToken, storedClientId] = await Promise.all([getStoredToken(), getClientId()]);
      if (cancelled) return;
      setTokenState(storedToken);
      setClientIdState(storedClientId);
      setBootstrapped(true);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const viewerQuery = useQuery({
    queryKey: ["anilist", "viewer", token],
    queryFn: () => fetchViewer(token!),
    enabled: Boolean(token),
    retry: 1,
    staleTime: 60_000,
  });

  const setToken = useCallback(
    async (next: string) => {
      logoutOnce.current = false;
      await setStoredToken(next);
      setTokenState(next);
      await queryClient.invalidateQueries({ queryKey: ["anilist"] });
    },
    [queryClient],
  );

  const logout = useCallback(async () => {
    await clearStoredToken();
    await clearAllListCache();
    setTokenState(null);
    queryClient.removeQueries({ queryKey: ["anilist"] });
  }, [queryClient]);

  // Drop bad tokens so the user isn't stuck on a broken session.
  useEffect(() => {
    if (!token || !viewerQuery.isError) return;
    if (!isAuthFailure(viewerQuery.error)) return;
    if (logoutOnce.current) return;
    logoutOnce.current = true;
    void logout();
  }, [token, viewerQuery.isError, viewerQuery.error, logout]);

  const saveClientId = useCallback(async (next: string) => {
    await persistClientId(next.trim());
    setClientIdState(next.trim());
  }, []);

  const ingestOAuthCallback = useCallback(
    async (raw: string) => {
      const parsed = parseOAuthCallback(raw);
      if (!parsed) return false;
      await setToken(parsed);
      return true;
    },
    [setToken],
  );

  const value = useMemo<AuthState>(
    () => ({
      token,
      clientId,
      viewer: viewerQuery.data ?? null,
      viewerError: (viewerQuery.error as Error | null) ?? null,
      ready: bootstrapped && (!token || (!viewerQuery.isLoading && !viewerQuery.isFetching)),
      setToken,
      logout,
      saveClientId,
      ingestOAuthCallback,
    }),
    [
      token,
      clientId,
      viewerQuery.data,
      viewerQuery.error,
      viewerQuery.isLoading,
      viewerQuery.isFetching,
      bootstrapped,
      setToken,
      logout,
      saveClientId,
      ingestOAuthCallback,
    ],
  );

  return createElement(AuthContext.Provider, { value }, children);
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
