import { useEffect, useState, type ReactNode } from "react";
import { beginOAuthLogin } from "@/lib/anilist/auth";
import { useAuth } from "@/lib/auth-context";

const ANILIST_SIGNUP = "https://anilist.co/signup";
const ANILIST_DEVELOPER = "https://anilist.co/settings/developer";
const ANILIST_AUTH_DOCS = "https://docs.anilist.co/guide/auth/";
const PIN_REDIRECT = "https://anilist.co/api/v2/oauth/pin";
const DEEP_LINK_REDIRECT = "toki://auth/callback";

function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function ExtLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="font-medium text-accent underline-offset-2 hover:underline"
    >
      {children}
    </a>
  );
}

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <section className="space-y-3 rounded-lg border border-border bg-surface p-5">
      <h2 className="text-sm font-semibold text-text">
        <span className="mr-2 tabular-nums text-text-muted">{n}.</span>
        {title}
      </h2>
      {children}
    </section>
  );
}

async function copyText(value: string) {
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    // Clipboard can fail in some WebViews; user can still select the code.
  }
}

export function LoginPage() {
  const { clientId, saveClientId, setToken, ingestOAuthCallback } = useAuth();
  const [clientIdDraft, setClientIdDraft] = useState(clientId ?? "");
  const [tokenDraft, setTokenDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [schemeReady, setSchemeReady] = useState(false);
  const [inDesktop, setInDesktop] = useState(false);

  const redirectUri = inDesktop && schemeReady ? DEEP_LINK_REDIRECT : PIN_REDIRECT;

  useEffect(() => {
    const desktop = isTauri();
    setInDesktop(desktop);
    if (!desktop) return;

    let cancelled = false;
    void (async () => {
      try {
        const { register, isRegistered } = await import("@tauri-apps/plugin-deep-link");
        // Belt-and-suspenders with Rust register_all — ensures toki:// points at this build.
        await register("toki");
        const ok = await isRegistered("toki");
        if (!cancelled) setSchemeReady(ok ?? true);
      } catch {
        if (!cancelled) setSchemeReady(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, []);

  async function onCopyRedirect() {
    await copyText(redirectUri);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  }

  async function onSaveClientId() {
    setError(null);
    if (!clientIdDraft.trim()) {
      setError("Paste the Client ID from AniList Developer settings.");
      return;
    }
    await saveClientId(clientIdDraft.trim());
  }

  async function onBrowserLogin() {
    setError(null);
    setBusy(true);
    try {
      const id = clientIdDraft.trim() || clientId;
      if (!id) {
        setError("Finish step 3 — paste and save your Client ID first.");
        return;
      }
      await saveClientId(id);
      await beginOAuthLogin(id);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not open the browser.");
    } finally {
      setBusy(false);
    }
  }

  async function onFinishWithToken() {
    setError(null);
    const raw = tokenDraft.trim();
    if (!raw) {
      setError("Paste the access token (or the full toki://… / pin URL).");
      return;
    }
    setBusy(true);
    try {
      const fromUrl = await ingestOAuthCallback(raw);
      if (fromUrl) return;
      await setToken(raw);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save that token.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto flex min-h-full max-w-xl flex-col justify-center gap-6 px-6 py-12">
      <header className="space-y-2">
        <h1 className="text-3xl font-semibold tracking-tight">Connect AniList</h1>
        <p className="text-sm text-text-secondary">
          Toki reads and updates your anime list on AniList. Follow these steps once — takes a few
          minutes.
        </p>
      </header>

      <ol className="m-0 flex list-none flex-col gap-4 p-0">
        <li>
          <Step n={1} title="AniList account">
            <p className="text-sm text-text-secondary">
              You need an AniList account. If you already have one, skip this step.
            </p>
            <p className="text-sm">
              <ExtLink href={ANILIST_SIGNUP}>Create an account on AniList</ExtLink>
            </p>
          </Step>
        </li>

        <li>
          <Step n={2} title="Create an API client">
            <p className="text-sm text-text-secondary">
              Open Developer settings, then choose{" "}
              <strong className="font-medium text-text">Create New Application</strong>. Use the
              Redirect URL below exactly.
            </p>
            <p className="text-sm">
              <ExtLink href={ANILIST_DEVELOPER}>Open AniList Developer settings</ExtLink>
            </p>
            <dl className="space-y-2 rounded-md border border-border bg-bg px-3 py-3 text-sm">
              <div>
                <dt className="text-xs text-text-muted">Name</dt>
                <dd className="text-text-secondary">Anything you like (e.g. Toki)</dd>
              </div>
              <div>
                <dt className="text-xs text-text-muted">Redirect URL (required)</dt>
                <dd className="flex flex-wrap items-center gap-2">
                  <code className="break-all text-text">{redirectUri}</code>
                  <button
                    type="button"
                    className="text-xs font-medium text-accent hover:underline"
                    onClick={() => void onCopyRedirect()}
                  >
                    {copied ? "Copied" : "Copy"}
                  </button>
                </dd>
              </div>
            </dl>
            {inDesktop ? (
              <p className="text-xs text-text-muted">
                {schemeReady
                  ? "toki:// is registered for this app — after Approve, your browser should return here automatically."
                  : "Still registering toki://… If Approve does not return, use the pin URL fallback in step 5."}
              </p>
            ) : (
              <p className="text-xs text-text-muted">
                Browser-only mode: use the pin redirect. For <code className="text-text">toki://</code>{" "}
                auto-return, run the desktop app with <code className="text-text">npm run tauri dev</code>.
              </p>
            )}
            <p className="text-xs text-text-muted">
              After you save, AniList shows a <strong className="font-medium">Client ID</strong>{" "}
              (a number). You do not need the secret.{" "}
              <ExtLink href={ANILIST_AUTH_DOCS}>AniList auth docs</ExtLink>
              {inDesktop ? (
                <>
                  {" "}
                  Pin fallback if needed: <code className="text-text">{PIN_REDIRECT}</code>.
                </>
              ) : null}
            </p>
          </Step>
        </li>

        <li>
          <Step n={3} title="Paste your Client ID here">
            <p className="text-sm text-text-secondary">
              Copy the Client ID from the application you just created, paste it below, then save.
            </p>
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-text-muted">Client ID</span>
              <input
                value={clientIdDraft}
                onChange={(e) => setClientIdDraft(e.target.value)}
                placeholder="e.g. 12345"
                inputMode="numeric"
                autoComplete="off"
                className="w-full rounded-md border border-border bg-bg px-3 py-2 text-sm text-text placeholder:text-text-muted"
              />
            </label>
            <button
              type="button"
              onClick={() => void onSaveClientId()}
              className="rounded-md bg-surface-active px-3 py-2 text-sm font-medium text-text hover:bg-surface-hover"
            >
              Save Client ID
            </button>
            {clientId ? (
              <p className="text-xs text-success">Saved Client ID: {clientId}</p>
            ) : null}
          </Step>
        </li>

        <li>
          <Step n={4} title="Sign in with AniList">
            <p className="text-sm text-text-secondary">
              Opens AniList in your browser. Approve access.
              {inDesktop && schemeReady
                ? " Toki should come back to the front with your session."
                : " Then paste the token in step 5."}
            </p>
            <button
              type="button"
              disabled={busy}
              onClick={() => void onBrowserLogin()}
              className="w-full rounded-md bg-accent px-3 py-2.5 text-sm font-semibold text-accent-fg hover:opacity-90 disabled:opacity-50"
            >
              Open AniList login
            </button>
          </Step>
        </li>

        <li>
          <Step n={5} title={inDesktop && schemeReady ? "If Approve did not return" : "Paste the access token"}>
            <p className="text-sm text-text-secondary">
              {inDesktop && schemeReady
                ? "If the browser stuck on a toki:// page, copy the whole address bar and paste it here. Or switch your AniList client redirect to the pin URL and paste that token."
                : "Copy the access token from the AniList pin page (or a full redirect URL) and paste it here."}
            </p>
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-text-muted">Token or redirect URL</span>
              <textarea
                value={tokenDraft}
                onChange={(e) => setTokenDraft(e.target.value)}
                rows={3}
                placeholder={`${DEEP_LINK_REDIRECT}#access_token=… or bare token`}
                className="w-full rounded-md border border-border bg-bg px-3 py-2 text-sm text-text placeholder:text-text-muted"
              />
            </label>
            <button
              type="button"
              disabled={busy}
              onClick={() => void onFinishWithToken()}
              className="w-full rounded-md border border-border bg-bg px-3 py-2.5 text-sm font-semibold text-text hover:bg-surface-hover disabled:opacity-50"
            >
              Save token and continue
            </button>
          </Step>
        </li>
      </ol>

      {error ? (
        <p
          className="rounded-md border border-error/40 bg-error/10 px-3 py-2 text-sm text-error"
          role="alert"
        >
          {error}
        </p>
      ) : null}
    </div>
  );
}
