import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CODEC_HELP_EVENT } from "@/components/CodecSetupModal";

const { MockHls, mockSetFullscreen, mockWebviewCanPlayStreams } = vi.hoisted(() => {
  type HlsHandler = (event: string, data?: unknown) => void;

  class MockHls {
    static isSupported = vi.fn(() => true);
    static Events = {
      MANIFEST_PARSED: "hlsManifestParsed",
      AUDIO_TRACKS_UPDATED: "hlsAudioTracksUpdated",
      ERROR: "hlsError",
    };
    static ErrorTypes = {
      MEDIA_ERROR: "mediaError",
      NETWORK_ERROR: "networkError",
      OTHER_ERROR: "otherError",
    };
    static ErrorDetails = {
      BUFFER_STALLED_ERROR: "bufferStalledError",
      MANIFEST_LOAD_ERROR: "manifestLoadError",
    };

    static lastInstance: MockHls | null = null;

    handlers = new Map<string, HlsHandler[]>();
    loadSource = vi.fn();
    attachMedia = vi.fn();
    destroy = vi.fn();
    recoverMediaError = vi.fn();
    startLoad = vi.fn();
    currentLevel = -1;
    audioTrack = 0;

    constructor(_config?: unknown) {
      MockHls.lastInstance = this;
    }

    on(event: string, fn: HlsHandler) {
      const list = this.handlers.get(event) ?? [];
      list.push(fn);
      this.handlers.set(event, list);
    }

    emit(event: string, data?: unknown) {
      for (const fn of this.handlers.get(event) ?? []) {
        fn(event, data);
      }
    }
  }

  return {
    MockHls,
    mockSetFullscreen: vi.fn(async () => undefined),
    mockWebviewCanPlayStreams: vi.fn(() => true),
  };
});

vi.mock("hls.js", () => ({
  default: MockHls,
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ setFullscreen: mockSetFullscreen }),
}));

vi.mock("@/lib/codecs", () => ({
  webviewCanPlayStreams: () => mockWebviewCanPlayStreams(),
}));

vi.mock("@/lib/prefs", () => ({
  usePrefs: () => ({ pauseOnBlur: false }),
}));

vi.mock("@/lib/remote", () => ({
  installPlatform: () => "other",
}));

import { EmbeddedPlayer } from "@/components/EmbeddedPlayer";

function setupVideoElementMocks(video: HTMLVideoElement, opts: { duration?: number } = {}) {
  let currentTime = 0;
  let paused = true;
  let muted = false;
  let volume = 1;
  const duration = opts.duration ?? 1440;
  const textTrack = { mode: "showing" };
  const textTracks = Object.assign([textTrack], {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  });

  Object.defineProperty(video, "duration", { configurable: true, get: () => duration });
  Object.defineProperty(video, "currentTime", {
    configurable: true,
    get: () => currentTime,
    set: (v: number) => {
      currentTime = v;
    },
  });
  Object.defineProperty(video, "paused", { configurable: true, get: () => paused });
  Object.defineProperty(video, "muted", {
    configurable: true,
    get: () => muted,
    set: (v: boolean) => {
      muted = v;
    },
  });
  Object.defineProperty(video, "volume", {
    configurable: true,
    get: () => volume,
    set: (v: number) => {
      volume = v;
    },
  });
  Object.defineProperty(video, "buffered", {
    configurable: true,
    get: () => ({ length: 0, start: () => 0, end: () => 0 }),
  });
  Object.defineProperty(video, "textTracks", { configurable: true, get: () => textTracks });
  video.canPlayType = vi.fn((): CanPlayTypeResult => "");
  video.play = vi.fn(async () => {
    paused = false;
    video.dispatchEvent(new Event("play"));
  });
  video.pause = vi.fn(() => {
    paused = true;
    video.dispatchEvent(new Event("pause"));
  });

  return {
    setTime(t: number) {
      currentTime = t;
      video.dispatchEvent(new Event("timeupdate"));
    },
    textTrack,
  };
}

describe("EmbeddedPlayer", () => {
  beforeEach(() => {
    localStorage.clear();
    MockHls.lastInstance = null;
    MockHls.isSupported.mockReturnValue(true);
    mockWebviewCanPlayStreams.mockReturnValue(true);
    mockSetFullscreen.mockClear();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;

    Object.defineProperty(HTMLMediaElement.prototype, "textTracks", {
      configurable: true,
      get: () =>
        Object.assign([], {
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        }),
    });
    HTMLMediaElement.prototype.canPlayType = vi.fn((): CanPlayTypeResult => "");
    HTMLMediaElement.prototype.play = vi.fn(async () => undefined);
    HTMLMediaElement.prototype.pause = vi.fn();
  });

  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  });

  it("initializes hls.js, selects quality & dub audio track, and reports codec errors when unsupported", () => {
    const onDubTrack = vi.fn();
    render(
      <EmbeddedPlayer
        playlistUrl="http://127.0.0.1:9999/tok/v/stream"
        title="Frieren — Episode 1"
        preferDub
        onDubTrack={onDubTrack}
        settings={{
          quality: "720",
          onQuality: vi.fn(),
          dub: true,
          onDub: vi.fn(),
          autoSkip: false,
          onAutoSkip: vi.fn(),
        }}
      />,
    );

    expect(screen.getByText("Loading stream…")).toBeInTheDocument();
    const hls = MockHls.lastInstance!;
    expect(hls.loadSource).toHaveBeenCalledWith("http://127.0.0.1:9999/tok/v/stream");

    const video = document.querySelector("video")!;
    setupVideoElementMocks(video);

    act(() => {
      hls.emit(MockHls.Events.MANIFEST_PARSED, { levels: [{ height: 1080 }, { height: 720 }, { height: 480 }] });
      hls.emit(MockHls.Events.AUDIO_TRACKS_UPDATED, {
        audioTracks: [
          { lang: "ja", name: "Japanese" },
          { lang: "en", name: "English" },
        ],
      });
    });

    expect(screen.queryByText("Loading stream…")).not.toBeInTheDocument();
    expect(hls.currentLevel).toBe(1);
    expect(hls.audioTrack).toBe(1);
    expect(onDubTrack).toHaveBeenCalledTimes(1);
  });

  it("shows codec hint alert and dispatches CODEC_HELP_EVENT when WebView lacks H.264/AAC", () => {
    mockWebviewCanPlayStreams.mockReturnValue(false);
    const onError = vi.fn();
    const codecListener = vi.fn();
    window.addEventListener(CODEC_HELP_EVENT, codecListener);

    render(<EmbeddedPlayer playlistUrl="http://127.0.0.1:9999/tok/v/stream" onError={onError} />);

    expect(screen.getByRole("alert")).toHaveTextContent("can't decode H.264/AAC");
    expect(onError).toHaveBeenCalledWith(expect.stringContaining("H.264/AAC"));
    expect(codecListener).toHaveBeenCalledTimes(1);
    window.removeEventListener(CODEC_HELP_EVENT, codecListener);
  });

  it("caps fatal MEDIA_ERROR recoveries and then surfaces error and destroys hls instance", () => {
    const onError = vi.fn();
    render(<EmbeddedPlayer playlistUrl="http://127.0.0.1:9999/tok/v/stream" onError={onError} />);
    const hls = MockHls.lastInstance!;

    act(() => {
      hls.emit(MockHls.Events.ERROR, { fatal: true, type: MockHls.ErrorTypes.MEDIA_ERROR, details: "fragParsingError" });
      hls.emit(MockHls.Events.ERROR, { fatal: true, type: MockHls.ErrorTypes.MEDIA_ERROR, details: "fragParsingError" });
    });
    expect(hls.recoverMediaError).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();

    act(() => {
      hls.emit(MockHls.Events.ERROR, { fatal: true, type: MockHls.ErrorTypes.MEDIA_ERROR, details: "fragParsingError" });
    });
    expect(onError).toHaveBeenCalledTimes(1);
    expect(hls.destroy).toHaveBeenCalled();
  });

  it("shows AniSkip skip intro button, skips on click, and shows Up Next card near credits", async () => {
    const onNext = vi.fn();
    const onMarkWatched = vi.fn(async () => undefined);
    render(
      <EmbeddedPlayer
        playlistUrl="http://127.0.0.1:9999/tok/v/stream"
        nextLabel="Episode 2"
        onNext={onNext}
        onMarkWatched={onMarkWatched}
        skipTimes={[
          { type: "op", start: 60, end: 150, episodeLength: 1440 },
          { type: "ed", start: 1320, end: 1410, episodeLength: 1440 },
        ]}
      />,
    );

    const video = document.querySelector("video")!;
    const ctrl = setupVideoElementMocks(video, { duration: 1440 });
    const hls = MockHls.lastInstance!;

    act(() => {
      hls.emit(MockHls.Events.MANIFEST_PARSED, { levels: [] });
      ctrl.setTime(75);
    });

    const skipBtn = screen.getByRole("button", { name: "Skip intro" });
    fireEvent.click(skipBtn);
    expect(video.currentTime).toBe(150);
    expect(screen.getByText("Skipped intro")).toBeInTheDocument();

    act(() => {
      ctrl.setTime(1325);
    });

    expect(screen.getByText("Up next")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Play next" }));
    expect(onNext).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Mark watched" }));
    await waitFor(() => expect(onMarkWatched).toHaveBeenCalledTimes(1));
  });

  it("handles keyboard shortcuts, Tauri fullscreen IPC, subtitle toggle, and position reporting", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    const onPosition = vi.fn();

    render(
      <EmbeddedPlayer
        playlistUrl="http://127.0.0.1:9999/tok/v/stream"
        subtitleUrl="http://127.0.0.1:9999/tok/s/sub"
        onPosition={onPosition}
      />,
    );

    const video = document.querySelector("video")!;
    const ctrl = setupVideoElementMocks(video, { duration: 1440 });
    const hls = MockHls.lastInstance!;

    act(() => {
      hls.emit(MockHls.Events.MANIFEST_PARSED, { levels: [] });
      ctrl.setTime(120);
    });

    // Seek forward with 'l' (+10s)
    fireEvent.keyDown(window, { key: "l" });
    expect(video.currentTime).toBe(130);

    // Mute with 'm'
    fireEvent.keyDown(window, { key: "m" });
    expect(video.muted).toBe(true);

    // Toggle subtitles with 'c'
    expect(video.querySelector("track")?.getAttribute("src")).toBe("http://127.0.0.1:9999/tok/s/sub");
    fireEvent.keyDown(window, { key: "c" });
    await waitFor(() => expect(ctrl.textTrack.mode).toBe("hidden"));

    // Fullscreen with 'f' -> calls Tauri getCurrentWindow().setFullscreen(true)
    fireEvent.keyDown(window, { key: "f" });
    await waitFor(() => expect(mockSetFullscreen).toHaveBeenCalledWith(true));

    // Pause reports position
    act(() => {
      video.pause();
    });
    expect(onPosition).toHaveBeenCalledWith(130, 1440);
  });
});
