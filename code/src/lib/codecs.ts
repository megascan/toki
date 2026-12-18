import { inTauri } from "@/lib/secrets";

/** Provider streams are H.264 High + AAC-LC; hls.js remuxes them to fMP4. */
export const STREAM_MIME = 'video/mp4; codecs="avc1.640028,mp4a.40.2"';

export type CodecComponent = {
  id: string;
  label: string;
  /** GStreamer elements, any of which satisfies this component. */
  elements: string[];
  found: boolean;
};

export type CodecProbe = {
  /** False off Linux: the platform WebView decodes H.264/AAC itself. */
  applies: boolean;
  ready: boolean;
  components: CodecComponent[];
  distroName?: string;
  /** Only the packages behind missing components; only for distros with a verified mapping. */
  installCommand?: string;
  /** Distro codec docs where a one-line command isn't reliable (Fedora, openSUSE). */
  guideUrl?: string;
};

/**
 * What this WebView can play right now. Fixed for the life of the process on
 * WebKitGTK, which reads the GStreamer registry once at launch.
 */
export function webviewCanPlayStreams(): boolean {
  const mse =
    window.MediaSource ??
    (window as { ManagedMediaSource?: typeof MediaSource }).ManagedMediaSource;
  return Boolean(mse?.isTypeSupported(STREAM_MIME));
}

/** What the system has installed now (live, via gst-inspect). Null outside Tauri. */
export async function codecProbe(): Promise<CodecProbe | null> {
  if (!inTauri()) return null;
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<CodecProbe>("codec_probe");
}

export async function restartApp(): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("app_restart");
}
