import JASSUB from "jassub";
import defaultFontUrl from "jassub/dist/default.woff2?url";
import modernWasmWorkerUrl from "jassub/dist/wasm/jassub-worker-modern.js?url";
import modernWasmUrl from "jassub/dist/wasm/jassub-worker-modern.wasm?url";
import wasmWorkerUrl from "jassub/dist/wasm/jassub-worker.js?url";
import wasmUrl from "jassub/dist/wasm/jassub-worker.wasm?url";

export type JassubHandle = {
  ready: Promise<void>;
  setVisible: (visible: boolean) => void;
  resize: (forceRepaint?: boolean) => void;
  destroy: () => void;
};

/** Appends `?format=raw` (or `&format=raw`) to request raw ASS bytes from the stream proxy. */
export function rawSubtitleUrl(subtitleUrl: string): string {
  return subtitleUrl.includes("?") ? `${subtitleUrl}&format=raw` : `${subtitleUrl}?format=raw`;
}

/** True when a subtitle payload carries the SSA/ASS `[Script Info]` header (ignoring any UTF-8 BOM). */
export function isAssSubtitle(text: string): boolean {
  return text.replace(/^\uFEFF/, "").trimStart().startsWith("[Script Info]");
}

function absUrl(path: string): string {
  return new URL(path, window.location.href).href;
}

/**
 * Mounts a JASSUB (libass WASM) renderer attached to `video` using bundled
 * local WASM, worker, and fallback font assets (no external CDN fetches).
 * Calls `onError` if initialization fails or the worker crashes so the caller
 * can fall back to the native WebVTT `<track>`.
 */
export function createJassubRenderer(
  video: HTMLVideoElement,
  assContent: string,
  onError: () => void,
): JassubHandle {
  let destroyed = false;
  let readyResolved = false;
  let visible = true;
  let errored = false;

  const fail = () => {
    if (destroyed || errored) return;
    errored = true;
    destroy();
    onError();
  };

  const fontUrl = absUrl(defaultFontUrl);
  const instance = new JASSUB({
    video,
    subContent: assContent,
    wasmUrl: absUrl(wasmUrl),
    modernWasmUrl: absUrl(modernWasmUrl),
    wasmWorkerUrl: absUrl(wasmWorkerUrl),
    modernWasmWorkerUrl: absUrl(modernWasmWorkerUrl),
    fonts: [fontUrl],
    availableFonts: { "liberation sans": fontUrl },
    defaultFont: "liberation sans",
    // Never fetch fonts from remote CDNs so LAN/offline playback stays self-contained.
    queryFonts: "local",
  });

  const canvas = instance._canvas;
  const worker = instance._worker;

  const applyVisibility = () => {
    if (!canvas) return;
    canvas.style.visibility = visible ? "visible" : "hidden";
  };
  applyVisibility();

  const onWorkerError = () => fail();
  worker?.addEventListener("error", onWorkerError);
  worker?.addEventListener("messageerror", onWorkerError);

  const ready = instance.ready.then(
    () => {
      if (destroyed) return;
      readyResolved = true;
      applyVisibility();
      void instance.resize(true).catch(() => undefined);
    },
    () => {
      fail();
    },
  );

  function setVisible(next: boolean) {
    visible = next;
    applyVisibility();
    if (next && readyResolved && !destroyed) {
      void instance.resize(true).catch(() => undefined);
    }
  }

  function resize(forceRepaint = false) {
    if (!readyResolved || destroyed) return;
    void instance.resize(forceRepaint).catch(() => undefined);
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    worker?.removeEventListener("error", onWorkerError);
    worker?.removeEventListener("messageerror", onWorkerError);
    // Remove canvas synchronously so teardown never leaves a stale element behind.
    try {
      canvas?.remove();
    } catch {
      /* ignore */
    }
    if (!readyResolved) {
      // `instance.destroy()` awaits `this.ready`, which may hang if the worker
      // failed to load; terminate immediately in that case.
      try {
        instance._removeListeners();
        worker?.terminate();
      } catch {
        /* ignore */
      }
      return;
    }
    void instance.destroy().catch(() => {
      try {
        worker?.terminate();
      } catch {
        /* ignore */
      }
    });
  }

  return { ready, setVisible, resize, destroy };
}
