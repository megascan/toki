import { MoreVertical, Share, Smartphone, X } from "lucide-react";
import { useEffect, useState } from "react";
import { inRemote, installPlatform, isStandalone } from "@/lib/remote";

const DISMISSED_KEY = "toki:install-hint:dismissed";

/** Chrome's install prompt (only fires on HTTPS, so rarely on a LAN). */
type InstallPromptEvent = Event & { prompt: () => Promise<void> };

/**
 * Server mode, in a phone browser: suggest adding Toki to the home screen so
 * it opens full-screen like an app. Browsers won't install from a plain-HTTP
 * LAN address by themselves, so this mostly explains where the menu item is.
 */
export function InstallHint() {
  const [show, setShow] = useState(
    () =>
      inRemote() &&
      !isStandalone() &&
      localStorage.getItem(DISMISSED_KEY) !== "1",
  );
  const [prompt, setPrompt] = useState<InstallPromptEvent | null>(null);

  useEffect(() => {
    if (!show) return;
    const onPrompt = (e: Event) => {
      e.preventDefault();
      setPrompt(e as InstallPromptEvent);
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    return () => window.removeEventListener("beforeinstallprompt", onPrompt);
  }, [show]);

  if (!show) return null;
  const platform = installPlatform();
  const dismiss = () => {
    localStorage.setItem(DISMISSED_KEY, "1");
    setShow(false);
  };

  return (
    <div
      className="flex items-start gap-3 rounded-lg border border-accent/30 bg-accent/5 px-4 py-3"
      role="status"
    >
      <Smartphone className="mt-0.5 size-4 shrink-0 text-accent" aria-hidden />
      <div className="min-w-0 flex-1 text-sm text-text-secondary">
        <p className="font-semibold text-text">Put Toki on your home screen</p>
        <p className="mt-0.5">
          {prompt ? (
            "Opens full-screen like an app, already signed in."
          ) : platform === "ios" ? (
            <>
              Tap{" "}
              <Share
                className="inline size-3.5 align-[-2px]"
                aria-label="Share"
              />{" "}
              in Safari, then{" "}
              <span className="text-text">Add to Home Screen</span>.
            </>
          ) : platform === "android" ? (
            <>
              Open the browser menu{" "}
              <MoreVertical
                className="inline size-3.5 align-[-2px]"
                aria-label="menu"
              />
              , then <span className="text-text">Add to Home screen</span>.
            </>
          ) : (
            <>Use your browser's “Add to Home Screen” or “Install” option.</>
          )}
        </p>
        {prompt ? (
          <button
            type="button"
            onClick={() => void prompt.prompt().then(dismiss)}
            className="mt-2 inline-flex h-8 pointer-coarse:h-10 items-center rounded-md bg-accent px-3 text-xs font-semibold text-accent-fg hover:opacity-90"
          >
            Install
          </button>
        ) : null}
      </div>
      <button
        type="button"
        onClick={dismiss}
        className="-mr-2 -mt-1 flex size-8 pointer-coarse:size-10 shrink-0 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-surface-hover hover:text-text"
        aria-label="Don't show again"
      >
        <X className="size-4" aria-hidden />
      </button>
    </div>
  );
}
