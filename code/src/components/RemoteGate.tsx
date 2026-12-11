/**
 * Server mode, phone side (lib/remote.ts): before the app mounts, swap this
 * browser's profile registry for the profile the pairing link belongs to and
 * hold its token in memory — AuthProvider then signs straight in. Without a
 * working pairing, lists the computer's profiles to sign in as (or takes a
 * pairing link). Passes through on desktop.
 */
import { Suspense, lazy, useEffect, useState, type ReactNode } from "react";
import { setStoredToken } from "@/lib/anilist/auth";
import {
  PROFILE_LS_KEYS,
  deleteProfile,
  getProfiles,
  scopedKey,
  upsertProfile,
} from "@/lib/profiles";
import {
  RemoteUnpairedError,
  captureRemoteKey,
  fetchRemoteSession,
  inRemote,
  type RemoteSession,
} from "@/lib/remote";

const RemotePairScreen = lazy(() =>
  import("@/components/RemotePairScreen").then((m) => ({ default: m.RemotePairScreen })),
);

type GateState =
  | { kind: "loading" }
  | { kind: "ready" }
  | { kind: "unpaired"; message?: string }
  | { kind: "error"; message: string };

async function adopt(s: RemoteSession) {
  const { id } = s.profile;
  // This browser is one person: whoever the link was made for.
  for (const p of getProfiles()) if (p.id !== id) deleteProfile(p.id);
  upsertProfile(s.profile);
  await setStoredToken(id, s.token);
  for (const key of PROFILE_LS_KEYS) {
    const v = s.seed[key];
    if (v != null && localStorage.getItem(scopedKey(key, id)) == null) localStorage.setItem(scopedKey(key, id), v);
  }
  localStorage.setItem("toki:onboarded", "1");
}

function Connecting() {
  return <div className="flex h-full items-center justify-center text-sm text-text-muted">Connecting to Toki…</div>;
}

export function RemoteGate({ children }: { children: ReactNode }) {
  const [remote] = useState(inRemote);
  const [state, setState] = useState<GateState>(() => (remote ? { kind: "loading" } : { kind: "ready" }));
  const [attempt, setAttempt] = useState(0);
  // Launched from the home screen with the key this device was unpaired from.
  const [declined, setDeclined] = useState(false);

  useEffect(() => {
    if (!remote) return;
    let cancelled = false;
    if (captureRemoteKey()) setDeclined(true);
    void fetchRemoteSession()
      .then(adopt)
      .then(() => !cancelled && setState({ kind: "ready" }))
      .catch((e: unknown) => {
        if (cancelled) return;
        if (e instanceof RemoteUnpairedError) {
          setState({ kind: "unpaired", message: attempt > 0 ? "That link didn't work — make a fresh one on your computer." : undefined });
        } else {
          setState({ kind: "error", message: e instanceof Error ? e.message : String(e) });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [remote, attempt]);

  if (state.kind === "ready") return children;
  if (state.kind === "loading") return <Connecting />;
  const retry = () => {
    setState({ kind: "loading" });
    setAttempt((n) => n + 1);
  };
  return (
    <Suspense fallback={<Connecting />}>
      <RemotePairScreen state={state} onRetry={retry} unpaired={declined} />
    </Suspense>
  );
}
