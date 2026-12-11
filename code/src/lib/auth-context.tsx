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
  clearLegacyToken,
  clearStoredToken,
  getLegacyToken,
  getStoredToken,
  parseOAuthCallback,
  setStoredToken,
  tokenUserId,
} from "@/lib/anilist/auth";
import { AniListError } from "@/lib/anilist/client";
import { clearListCache } from "@/lib/anilist/list-cache";
import { fetchViewer } from "@/lib/anilist/api";
import type { Viewer } from "@/lib/anilist/types";
import { adoptUnscopedDiscover, clearDiscover } from "@/lib/discover/store";
import { LOCAL_SCORE_FORMAT, clearLocalList } from "@/lib/local-list";
import {
  adoptUnscopedLocal,
  clearProfileLocal,
  createLocalProfile as registerLocalProfile,
  deleteProfile,
  getProfiles,
  isLocalProfile,
  markSignedOut,
  setActiveProfileId,
  upsertProfile,
  useProfiles,
  type Profile,
} from "@/lib/profiles";

type AuthState = {
  /** The active profile's AniList token; null while nobody is picked ("Who's watching?") or for a local profile. */
  token: string | null;
  /** Someone is using Toki right now (an AniList profile with a token, or a local profile). */
  signedIn: boolean;
  /** The active profile keeps its list on this computer only (lib/local-list.ts). */
  isLocal: boolean;
  /** The AniList user — or, for a local profile, a stand-in built from the profile. */
  viewer: Viewer | null;
  viewerError: Error | null;
  /** Why the last sign-in didn't stick (AniList rejected it, or was unreachable). */
  signInError: string | null;
  ready: boolean;
  profiles: Profile[];
  activeProfile: Profile | null;
  /** Make this profile the active one (callers check its PIN first). False when it needs a fresh sign-in. */
  switchProfile: (id: number) => Promise<boolean>;
  /** Back to "Who's watching?" (nobody active). */
  leaveProfile: () => void;
  /** Sign a profile out of Toki and forget its local data. */
  removeProfile: (id: number) => Promise<void>;
  /** Sign in from a toki:// callback (or pasted token): adds or refreshes that person's profile and switches to it. */
  ingestOAuthCallback: (raw: string) => Promise<boolean>;
  /** Make a local (no-account) profile and switch to it. Returns its id. */
  createLocalProfile: (name: string) => Promise<number>;
};

/** `token` is null for a local profile. */
type Session = { id: number; token: string | null };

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

/**
 * Pre-profiles installs had one unscoped token: make it the first profile.
 * The user id comes from the JWT, so this works offline; name and avatar fill
 * in once the Viewer query lands.
 */
async function migrateLegacySession(): Promise<void> {
  if (getProfiles().length) return;
  const legacy = await getLegacyToken().catch(() => null);
  if (!legacy) return;
  let viewer: Viewer | null = null;
  let id = tokenUserId(legacy);
  if (!id) {
    try {
      viewer = await fetchViewer(legacy);
      id = viewer.id;
    } catch {
      return; // Try again next launch.
    }
  }
  await setStoredToken(id, legacy);
  adoptUnscopedLocal(id);
  await adoptUnscopedDiscover(id).catch((e) => console.warn("toki: discovery migration failed", e));
  upsertProfile({
    id,
    name: viewer?.name ?? "You",
    avatar: viewer?.avatar.medium ?? viewer?.avatar.large ?? null,
    ...(viewer ? { scoreFormat: viewer.mediaListOptions?.scoreFormat ?? null } : {}),
  });
  await clearLegacyToken();
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const profiles = useProfiles();
  const [session, setSessionState] = useState<Session | null>(null);
  const [bootstrapped, setBootstrapped] = useState(false);
  const [signInError, setSignInError] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const droppedToken = useRef<string | null>(null);

  // The active id is also published module-wide (prefs/setup read it during
  // render), always together with the session so the two never disagree.
  const setSession = useCallback((next: Session | null) => {
    setActiveProfileId(next?.id ?? null);
    setSessionState(next);
  }, []);

  const switchProfile = useCallback(
    async (id: number) => {
      if (isLocalProfile(getProfiles().find((p) => p.id === id))) {
        setSession({ id, token: null });
        return true;
      }
      const token = await getStoredToken(id).catch(() => null);
      if (!token) {
        markSignedOut(id);
        return false;
      }
      setSession({ id, token });
      return true;
    },
    [setSession],
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        await migrateLegacySession();
      } catch (e) {
        console.warn("toki: could not migrate the existing sign-in to a profile", e);
      }
      // One person → straight in (unless they locked it with a PIN). More than
      // one → "Who's watching?" every launch.
      const list = getProfiles();
      if (!cancelled && list.length === 1 && !list[0].signedOut && !list[0].pin) await switchProfile(list[0].id);
      if (!cancelled) setBootstrapped(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [switchProfile]);

  const token = session?.token ?? null;

  const viewerQuery = useQuery({
    queryKey: ["anilist", "viewer", token],
    queryFn: () => fetchViewer(token!),
    enabled: Boolean(token),
    retry: 1,
    staleTime: 60_000,
  });

  // Keep the picker's name/avatar/scoreFormat fresh (people rename themselves on AniList).
  const remoteViewer = viewerQuery.data;
  useEffect(() => {
    if (!remoteViewer || remoteViewer.id !== session?.id) return;
    upsertProfile({
      id: remoteViewer.id,
      name: remoteViewer.name,
      avatar: remoteViewer.avatar.medium ?? remoteViewer.avatar.large,
      scoreFormat: remoteViewer.mediaListOptions?.scoreFormat ?? null,
    });
  }, [remoteViewer, session?.id]);

  const leaveProfile = useCallback(() => setSession(null), [setSession]);

  const removeProfile = useCallback(
    async (id: number) => {
      if (session?.id === id) setSession(null);
      await clearStoredToken(id);
      await clearListCache(id);
      await clearLocalList(id).catch(() => undefined);
      await clearDiscover(id).catch(() => undefined);
      clearProfileLocal(id);
      deleteProfile(id);
      queryClient.removeQueries({ queryKey: ["anilist", "lists", id] });
      queryClient.removeQueries({ queryKey: ["anilist", "entry", id] });
      queryClient.removeQueries({ queryKey: ["discover", id] });
    },
    [session?.id, setSession, queryClient],
  );

  // Expired or revoked token: keep the profile, just ask that person to sign in again.
  useEffect(() => {
    if (!session || !viewerQuery.isError) return;
    if (!isAuthFailure(viewerQuery.error)) return;
    if (droppedToken.current === session.token) return;
    droppedToken.current = session.token;
    markSignedOut(session.id);
    setSession(null);
    void clearStoredToken(session.id);
  }, [session, viewerQuery.isError, viewerQuery.error, setSession]);

  const ingestOAuthCallback = useCallback(
    async (raw: string) => {
      const next = parseOAuthCallback(raw);
      if (!next) return false;
      setSignInError(null);
      let who: Viewer;
      try {
        who = await fetchViewer(next);
      } catch (e) {
        setSignInError(
          isAuthFailure(e)
            ? "AniList didn't accept that sign-in. Give it another try?"
            : "Couldn't reach AniList to finish signing in. Check your connection and try again.",
        );
        return true;
      }
      const first = getProfiles().length === 0;
      await setStoredToken(who.id, next);
      if (first) {
        // First-run onboarding saved prefs before anyone signed in — they're this person's.
        adoptUnscopedLocal(who.id);
        await adoptUnscopedDiscover(who.id).catch(() => undefined);
      }
      upsertProfile({
        id: who.id,
        name: who.name,
        avatar: who.avatar.medium ?? who.avatar.large,
        scoreFormat: who.mediaListOptions?.scoreFormat ?? null,
      });
      queryClient.setQueryData(["anilist", "viewer", next], who);
      setSession({ id: who.id, token: next });
      return true;
    },
    [queryClient, setSession],
  );

  const createLocalProfile = useCallback(
    async (name: string) => {
      const first = getProfiles().length === 0;
      const id = registerLocalProfile(name);
      if (first) {
        // Same as a first AniList sign-in: onboarding's prefs belong to this person.
        adoptUnscopedLocal(id);
        await adoptUnscopedDiscover(id).catch(() => undefined);
      }
      setSession({ id, token: null });
      return id;
    },
    [setSession],
  );

  const activeProfile = useMemo(
    () => (session ? (profiles.find((p) => p.id === session.id) ?? null) : null),
    [profiles, session],
  );

  const isLocal = isLocalProfile(activeProfile);
  // Local profiles have no AniList user; list and settings code still wants a "who".
  const localViewer = useMemo<Viewer | null>(
    () =>
      isLocal && activeProfile
        ? {
            id: activeProfile.id,
            name: activeProfile.name,
            avatar: { large: activeProfile.avatar, medium: activeProfile.avatar },
            mediaListOptions: { scoreFormat: LOCAL_SCORE_FORMAT },
          }
        : null,
    [isLocal, activeProfile],
  );
  // Offline / initial-launch fallback for AniList profiles until live viewerQuery.data arrives.
  const fallbackViewer = useMemo<Viewer | null>(
    () =>
      !isLocal && activeProfile
        ? {
            id: activeProfile.id,
            name: activeProfile.name,
            avatar: { large: activeProfile.avatar, medium: activeProfile.avatar },
            mediaListOptions: { scoreFormat: activeProfile.scoreFormat ?? null },
          }
        : null,
    [isLocal, activeProfile],
  );
  const viewer = localViewer ?? viewerQuery.data ?? fallbackViewer;

  const value = useMemo<AuthState>(
    () => ({
      token,
      signedIn: session != null,
      isLocal,
      viewer,
      viewerError: (viewerQuery.error as Error | null) ?? null,
      signInError,
      ready: bootstrapped && (!token || Boolean(viewer) || !viewerQuery.isLoading),
      profiles,
      activeProfile,
      switchProfile,
      leaveProfile,
      removeProfile,
      ingestOAuthCallback,
      createLocalProfile,
    }),
    [
      token,
      session,
      isLocal,
      viewer,
      viewerQuery.error,
      viewerQuery.isLoading,
      signInError,
      bootstrapped,
      profiles,
      activeProfile,
      switchProfile,
      leaveProfile,
      removeProfile,
      ingestOAuthCallback,
      createLocalProfile,
    ],
  );

  return createElement(AuthContext.Provider, { value }, children);
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}

/** For screens that also render before AuthProvider mounts (RemoteGate's pairing screen). */
export function useOptionalAuth(): AuthState | null {
  return useContext(AuthContext);
}
