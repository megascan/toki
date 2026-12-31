import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React, { Profiler, useState } from "react";
import type { SkipSegment, SkipTime } from "@/lib/player/aniskip";

// ── Minimal DOM harness for React 19 createRoot in node:test ────────────────

class FakeEvent {
  type: string;
  bubbles: boolean;
  cancelable: boolean;
  defaultPrevented = false;
  target: FakeEventTarget | null = null;
  currentTarget: FakeEventTarget | null = null;
  relatedTarget: FakeEventTarget | null = null;
  eventPhase = 0;
  clientX: number;
  clientY: number;
  pointerId: number;
  pointerType: string;
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  _stopped = false;
  _immediateStopped = false;

  constructor(type: string, init: Record<string, unknown> = {}) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = Boolean(init.cancelable);
    this.relatedTarget = (init.relatedTarget as FakeEventTarget | null) ?? null;
    this.clientX = Number(init.clientX ?? 0);
    this.clientY = Number(init.clientY ?? 0);
    this.pointerId = Number(init.pointerId ?? 1);
    this.pointerType = String(init.pointerType ?? "mouse");
    this.key = String(init.key ?? "");
    this.ctrlKey = Boolean(init.ctrlKey);
    this.metaKey = Boolean(init.metaKey);
    this.altKey = Boolean(init.altKey);
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this._stopped = true;
  }
  stopImmediatePropagation() {
    this._stopped = true;
    this._immediateStopped = true;
  }
}

class FakeEventTarget {
  _listeners = new Map<string, { fn: (e: FakeEvent) => void; capture: boolean; once: boolean }[]>();
  parentNode: FakeNode | null = null;

  addEventListener(type: string, fn: (e: FakeEvent) => void, opts?: boolean | AddEventListenerOptions) {
    const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
    const once = typeof opts === "object" && Boolean(opts?.once);
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type)!.push({ fn, capture, once });
  }
  removeEventListener(type: string, fn: (e: FakeEvent) => void, opts?: boolean | AddEventListenerOptions) {
    const capture = typeof opts === "boolean" ? opts : Boolean(opts?.capture);
    const list = this._listeners.get(type);
    if (!list) return;
    const idx = list.findIndex((l) => l.fn === fn && l.capture === capture);
    if (idx >= 0) list.splice(idx, 1);
  }
  _invokeListeners(event: FakeEvent, capture: boolean) {
    const list = [...(this._listeners.get(event.type) ?? [])];
    for (const entry of list) {
      if (entry.capture !== capture) continue;
      if (entry.once) this.removeEventListener(event.type, entry.fn, entry.capture);
      entry.fn.call(this, event);
      if (event._immediateStopped) break;
    }
  }
  dispatchEvent(event: FakeEvent) {
    if (!event.target) event.target = this;
    const path: FakeEventTarget[] = [];
    let cur: FakeEventTarget | null = this;
    while (cur) {
      path.push(cur);
      if (cur.parentNode) cur = cur.parentNode;
      else if (cur === (globalThis as unknown as { document: FakeEventTarget }).document) {
        cur = (globalThis as unknown as { window: FakeEventTarget }).window;
      } else cur = null;
    }
    for (let i = path.length - 1; i >= 1; i--) {
      if (event._stopped) break;
      event.currentTarget = path[i];
      path[i]._invokeListeners(event, true);
    }
    if (!event._stopped) {
      event.currentTarget = this;
      this._invokeListeners(event, true);
      if (!event._immediateStopped) this._invokeListeners(event, false);
    }
    if (event.bubbles) {
      for (let i = 1; i < path.length; i++) {
        if (event._stopped) break;
        event.currentTarget = path[i];
        path[i]._invokeListeners(event, false);
      }
    }
    return !event.defaultPrevented;
  }
}

class FakeNode extends FakeEventTarget {
  nodeType: number;
  nodeName: string;
  childNodes: FakeNode[] = [];
  ownerDocument: FakeDocument | null = null;

  constructor(nodeType: number, nodeName: string) {
    super();
    this.nodeType = nodeType;
    this.nodeName = nodeName;
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get lastChild() {
    return this.childNodes[this.childNodes.length - 1] ?? null;
  }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
  }
  get previousSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const i = this.parentNode.childNodes.indexOf(this);
    return i > 0 ? (this.parentNode.childNodes[i - 1] ?? null) : null;
  }
  get parentElement(): FakeElement | null {
    return this.parentNode?.nodeType === 1 ? (this.parentNode as FakeElement) : null;
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent ?? "").join("");
  }
  set textContent(_v: string) {
    /* overridden on subclasses */
  }
  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    if (!child.ownerDocument) {
      child.ownerDocument = this.ownerDocument ?? (this.nodeType === 9 ? (this as unknown as FakeDocument) : null);
    }
    this.childNodes.push(child);
    return child;
  }
  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    if (!ref) return this.appendChild(child);
    if (child.parentNode) child.parentNode.removeChild(child);
    const idx = this.childNodes.indexOf(ref);
    child.parentNode = this;
    if (!child.ownerDocument) {
      child.ownerDocument = this.ownerDocument ?? (this.nodeType === 9 ? (this as unknown as FakeDocument) : null);
    }
    if (idx < 0) this.childNodes.push(child);
    else this.childNodes.splice(idx, 0, child);
    return child;
  }
  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  contains(other: FakeNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
}

class FakeText extends FakeNode {
  _data: string;
  constructor(text: string) {
    super(3, "#text");
    this._data = String(text);
  }
  get nodeValue() {
    return this._data;
  }
  set nodeValue(v: string) {
    this._data = String(v);
  }
  get textContent() {
    return this._data;
  }
  set textContent(v: string) {
    this._data = String(v);
  }
  get data() {
    return this._data;
  }
  set data(v: string) {
    this._data = String(v);
  }
}

class FakeComment extends FakeNode {
  data: string;
  constructor(text: string) {
    super(8, "#comment");
    this.data = String(text);
  }
}

class FakeElement extends FakeNode {
  tagName: string;
  namespaceURI = "http://www.w3.org/1999/xhtml";
  attributes = new Map<string, string>();
  style: Record<string, string | ((k: string, v?: string) => void)> = {
    setProperty(k: string, v?: string) {
      (this as Record<string, string>)[k] = v ?? "";
    },
    removeProperty(k: string) {
      delete (this as Record<string, string>)[k];
    },
  };
  dataset: Record<string, string> = {};
  _rect = { left: 100, top: 0, width: 600, height: 16, right: 700, bottom: 16 };
  _onGetRect?: () => void;

  // Video properties (present on <video>)
  paused = true;
  ended = false;
  currentTime = 0;
  duration = 0;
  playbackRate = 1;
  volume = 1;
  muted = false;
  buffered: TimeRanges = { length: 0, start: () => 0, end: () => 0 };
  textTracks = Object.assign([], {
    addEventListener() {},
    removeEventListener() {},
  });

  constructor(tag: string) {
    super(1, tag.toUpperCase());
    this.tagName = tag.toUpperCase();
  }
  play() {
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
  canPlayType() {
    return "probably";
  }
  get className() {
    return this.attributes.get("class") ?? "";
  }
  set className(v: string) {
    this.attributes.set("class", String(v));
  }
  get textContent() {
    return this.childNodes.map((c) => c.textContent ?? "").join("");
  }
  set textContent(v: string) {
    this.childNodes = [];
    if (v !== "" && v != null) this.appendChild(new FakeText(String(v)));
  }
  setAttribute(k: string, v: string) {
    this.attributes.set(k, String(v));
    if (k.startsWith("data-")) {
      const camel = k.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
      this.dataset[camel] = String(v);
    }
  }
  getAttribute(k: string) {
    return this.attributes.get(k) ?? null;
  }
  hasAttribute(k: string) {
    return this.attributes.has(k);
  }
  removeAttribute(k: string) {
    this.attributes.delete(k);
  }
  setPointerCapture() {}
  releasePointerCapture() {}
  getBoundingClientRect() {
    this._onGetRect?.();
    return { ...this._rect };
  }
  matches() {
    return false;
  }
  closest() {
    return null;
  }
  querySelectorAll(sel: string): FakeElement[] {
    const out: FakeElement[] = [];
    const attrMatch = sel.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
    const walk = (n: FakeNode) => {
      for (const c of n.childNodes) {
        if (c.nodeType === 1) {
          const el = c as FakeElement;
          if (attrMatch) {
            const [, attr, val] = attrMatch;
            if (val === undefined ? el.hasAttribute(attr) : el.getAttribute(attr) === val) out.push(el);
          } else if (sel.toLowerCase() === el.tagName.toLowerCase()) {
            out.push(el);
          }
          walk(el);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(sel: string): FakeElement | null {
    return this.querySelectorAll(sel)[0] ?? null;
  }
}

class FakeIFrameElement extends FakeElement {}

class FakeDocument extends FakeNode {
  documentElement: FakeElement;
  body: FakeElement;
  head: FakeElement;
  visibilityState = "visible";
  fullscreenElement: FakeElement | null = null;
  pictureInPictureEnabled = false;
  activeElement: FakeElement;
  defaultView: FakeEventTarget | null = null;

  constructor() {
    super(9, "#document");
    this.ownerDocument = this;
    this.documentElement = this.createElement("html");
    this.body = this.createElement("body");
    this.head = this.createElement("head");
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.activeElement = this.body;
  }
  createElement(tag: string) {
    const el = new FakeElement(tag);
    el.ownerDocument = this;
    return el;
  }
  createElementNS(ns: string, tag: string) {
    const el = new FakeElement(tag);
    el.namespaceURI = ns;
    el.ownerDocument = this;
    return el;
  }
  createTextNode(t: string) {
    const n = new FakeText(t);
    n.ownerDocument = this;
    return n;
  }
  createComment(t: string) {
    const n = new FakeComment(t);
    n.ownerDocument = this;
    return n;
  }
}

function installDomHarness() {
  const doc = new FakeDocument();
  const win = new FakeEventTarget();
  const resizeObservers: { cb: ResizeObserverCallback; targets: Set<FakeElement> }[] = [];

  class FakeResizeObserver {
    _entry: { cb: ResizeObserverCallback; targets: Set<FakeElement> };
    constructor(cb: ResizeObserverCallback) {
      this._entry = { cb, targets: new Set() };
      resizeObservers.push(this._entry);
    }
    observe(el: FakeElement) {
      this._entry.targets.add(el);
    }
    disconnect() {
      this._entry.targets.clear();
    }
  }

  const storageMap = new Map<string, string>();
  const storage = {
    getItem: (k: string) => storageMap.get(k) ?? null,
    setItem: (k: string, v: string) => {
      storageMap.set(k, String(v));
    },
    removeItem: (k: string) => {
      storageMap.delete(k);
    },
    clear: () => storageMap.clear(),
  };

  Object.assign(win, {
    document: doc,
    navigator: { userAgent: "Mozilla/5.0 (X11; Linux x86_64)", maxTouchPoints: 0, mediaSession: undefined },
    localStorage: storage,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    ResizeObserver: FakeResizeObserver,
    HTMLElement: FakeElement,
    HTMLVideoElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    Element: FakeElement,
    Node: FakeNode,
    Event: FakeEvent,
    PointerEvent: FakeEvent,
    KeyboardEvent: FakeEvent,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    requestAnimationFrame: (fn: FrameRequestCallback) => globalThis.setTimeout(() => fn(performance.now()), 0),
    cancelAnimationFrame: (id: number) => globalThis.clearTimeout(id),
    performance: globalThis.performance,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  doc.defaultView = win;

  const globals: Record<string, unknown> = {
    window: win,
    document: doc,
    navigator: (win as unknown as { navigator: unknown }).navigator,
    localStorage: storage,
    matchMedia: (win as unknown as { matchMedia: unknown }).matchMedia,
    ResizeObserver: FakeResizeObserver,
    HTMLElement: FakeElement,
    HTMLVideoElement: FakeElement,
    HTMLIFrameElement: FakeIFrameElement,
    Element: FakeElement,
    Node: FakeNode,
    Event: FakeEvent,
    PointerEvent: FakeEvent,
    KeyboardEvent: FakeEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const [k, v] of Object.entries(globals)) {
    Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
  }

  return {
    doc,
    win,
    triggerResize(target: FakeElement, width: number) {
      for (const ro of resizeObservers) {
        if (ro.targets.has(target)) {
          ro.cb(
            [{ contentRect: { width } } as ResizeObserverEntry],
            {} as ResizeObserver,
          );
        }
      }
    },
  };
}

// Install DOM globals before dynamically importing React DOM & player components
const dom = installDomHarness();
const { createRoot } = await import("react-dom/client");
const {
  EmbeddedPlayer,
  findActiveSegment,
  computeNearEnd,
  computeSeekPosition,
  computeBufferedEnd,
  formatTime,
} = await import("@/components/EmbeddedPlayer");
const { PlaybackMenu } = await import("@/components/PlaybackMenu");

// ── 1. Pure helper unit tests ───────────────────────────────────────────────

describe("EmbeddedPlayer timeline & discrete trigger helpers", () => {
  const segments: SkipSegment[] = [
    { id: "intro:90", kind: "intro", start: 90, end: 180 },
    { id: "credits:1320", kind: "credits", start: 1320, end: 1410 },
  ];

  it("findActiveSegment matches only inside [start, end - 0.5)", () => {
    assert.equal(findActiveSegment(segments, 89.99), null);
    assert.equal(findActiveSegment(segments, 90)?.id, "intro:90");
    assert.equal(findActiveSegment(segments, 179.49)?.id, "intro:90");
    assert.equal(findActiveSegment(segments, 179.5), null);
    assert.equal(findActiveSegment(segments, 1320)?.id, "credits:1320");
    assert.equal(findActiveSegment(segments, 1409.5), null);
  });

  it("computeNearEnd transitions accurately with and without credits segments", () => {
    const credits = segments[1];
    assert.equal(computeNearEnd(false, 1319.9, 1440, credits), false);
    assert.equal(computeNearEnd(false, 1320, 1440, credits), true);
    assert.equal(computeNearEnd(true, 10, 1440, credits), true);

    // Without credits: requires duration > 300 and remaining <= 60
    assert.equal(computeNearEnd(false, 250, 290, undefined), false);
    assert.equal(computeNearEnd(false, 1379, 1440, undefined), false);
    assert.equal(computeNearEnd(false, 1380, 1440, undefined), true);
  });

  it("computeSeekPosition clamps coordinates and handles invalid geometry", () => {
    const rect = { left: 100, width: 600 };
    assert.deepEqual(computeSeekPosition(100, rect, 1440), { x: 0, t: 0 });
    assert.deepEqual(computeSeekPosition(400, rect, 1440), { x: 300, t: 720 });
    assert.deepEqual(computeSeekPosition(700, rect, 1440), { x: 600, t: 1440 });
    assert.deepEqual(computeSeekPosition(50, rect, 1440), { x: 0, t: 0 });
    assert.deepEqual(computeSeekPosition(900, rect, 1440), { x: 600, t: 1440 });
    assert.deepEqual(computeSeekPosition(400, null, 1440), { x: 0, t: 0 });
    assert.deepEqual(computeSeekPosition(400, { left: 0, width: 0 }, 1440), { x: 0, t: 0 });
    assert.deepEqual(computeSeekPosition(400, rect, 0), { x: 0, t: 0 });
  });

  it("computeBufferedEnd selects the furthest buffered end covering currentTime + 0.5", () => {
    const ranges: TimeRanges = {
      length: 2,
      start: (i) => (i === 0 ? 0 : 400),
      end: (i) => (i === 0 ? 250 : 600),
    };
    assert.equal(computeBufferedEnd(ranges, 100), 250);
    assert.equal(computeBufferedEnd(ranges, 450), 600);
    assert.equal(computeBufferedEnd(null, 100), 0);
  });

  it("formatTime formats minutes and hours accurately", () => {
    assert.equal(formatTime(0), "0:00");
    assert.equal(formatTime(65), "1:05");
    assert.equal(formatTime(3661), "1:01:01");
    assert.equal(formatTime(-5), "0:00");
    assert.equal(formatTime(Number.NaN), "0:00");
  });
});

// ── 2. PlaybackMenu memoization test ────────────────────────────────────────

describe("PlaybackMenu memoization", () => {
  it("is wrapped in React.memo and skips re-renders when parent updates with stable props", async () => {
    const memoObj = PlaybackMenu as unknown as {
      $$typeof?: symbol;
      type: (...args: unknown[]) => unknown;
    };
    assert.equal(
      memoObj.$$typeof,
      Symbol.for("react.memo"),
      "PlaybackMenu must be wrapped in React.memo",
    );

    const origRender = memoObj.type;
    let menuRenders = 0;
    memoObj.type = function trackedPlaybackMenu(...args: unknown[]) {
      menuRenders++;
      return origRender.apply(this, args);
    };

    const container = dom.doc.createElement("div");
    dom.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);

    let triggerParentUpdate!: () => void;
    let triggerSpeedUpdate!: (r: number) => void;

    const stableOnQuality = () => {};
    const stableOnDub = () => {};
    const stableOnAutoSkip = () => {};
    const stableOnSpeed = () => {};
    const stableOnOpenChange = () => {};

    function Harness() {
      const [, setTick] = useState(0);
      const [speed, setSpeed] = useState(1);
      triggerParentUpdate = () => setTick((n) => n + 1);
      triggerSpeedUpdate = (r) => setSpeed(r);
      return React.createElement(PlaybackMenu, {
        variant: "icon",
        quality: "best",
        qualityLabel: "1080",
        onQuality: stableOnQuality,
        dub: false,
        onDub: stableOnDub,
        autoSkip: false,
        onAutoSkip: stableOnAutoSkip,
        speed,
        onSpeed: stableOnSpeed,
        skipStatus: "Skippable: intro, credits (from AniSkip).",
        onOpenChange: stableOnOpenChange,
      });
    }

    try {
      await React.act(async () => {
        root.render(React.createElement(Harness));
      });
      assert.equal(menuRenders, 1, "Initial mount should render PlaybackMenu once");

      menuRenders = 0;
      for (let i = 0; i < 20; i++) {
        await React.act(async () => {
          triggerParentUpdate();
        });
      }
      assert.equal(menuRenders, 0, "PlaybackMenu must not re-render when props are referentially stable");

      await React.act(async () => {
        triggerSpeedUpdate(1.5);
      });
      assert.equal(menuRenders, 1, "PlaybackMenu should re-render once when speed changes");
    } finally {
      memoObj.type = origRender;
      await React.act(async () => {
        root.unmount();
      });
      container.remove();
    }
  });
});

// ── 3. EmbeddedPlayer steady-state zero-commit & DOM isolation tests ────────

describe("EmbeddedPlayer isolated timeline DOM & zero steady-state commits", () => {
  const skipTimes: SkipTime[] = [
    { type: "op", start: 90, end: 180, episodeLength: 1440 },
    { type: "ed", start: 1320, end: 1410, episodeLength: 1440 },
  ];

  async function mountPlayer(extraProps: Record<string, unknown> = {}) {
    const container = dom.doc.createElement("div");
    dom.doc.body.appendChild(container);
    const root = createRoot(container as unknown as HTMLElement);

    const memoObj = PlaybackMenu as unknown as {
      type: (...args: unknown[]) => unknown;
    };
    const origMenuRender = memoObj.type;
    let menuRenders = 0;
    memoObj.type = function trackedPlaybackMenu(...args: unknown[]) {
      menuRenders++;
      return origMenuRender.apply(this, args);
    };

    let playerCommits = 0;
    let lastQualityCall: [string, number] | null = null;
    let lastDubCall: [boolean, number] | null = null;

    const settings = {
      quality: "best",
      qualityLabel: "1080",
      onQuality: (q: string, at: number) => {
        lastQualityCall = [q, at];
      },
      dub: false,
      onDub: (d: boolean, at: number) => {
        lastDubCall = [d, at];
      },
      autoSkip: false,
      onAutoSkip: () => {},
    };

    const renderWith = async (url = "http://127.0.0.1:9999/ep1.m3u8") => {
      await React.act(async () => {
        root.render(
          React.createElement(
            Profiler,
            {
              id: "EmbeddedPlayer",
              onRender: () => {
                playerCommits++;
              },
            },
            React.createElement(EmbeddedPlayer, {
              playlistUrl: url,
              title: "Episode 1",
              skipTimes,
              settings,
              nextLabel: "Episode 2",
              onNext: () => {},
              ...extraProps,
            }),
          ),
        );
      });
    };

    await renderWith();

    const playerRoot = container.firstChild as FakeElement;
    const video = container.querySelector("video")!;
    const seekBar = container.querySelector('[role="slider"]')!;
    const playedBar = container.querySelector("[data-timeline-played]")!;
    const bufferedBar = container.querySelector("[data-timeline-buffered]")!;
    const thumb = container.querySelector("[data-timeline-thumb]")!;
    const hoverBubble = container.querySelector("[data-timeline-hover]")!;

    // Load metadata and start playing
    await React.act(async () => {
      video.duration = 1440;
      video.paused = false;
      video.buffered = { length: 1, start: () => 0, end: () => 300 };
      video.dispatchEvent(new FakeEvent("loadedmetadata"));
      video.dispatchEvent(new FakeEvent("play"));
    });

    return {
      container,
      root,
      playerRoot,
      video,
      seekBar,
      playedBar,
      bufferedBar,
      thumb,
      hoverBubble,
      renderWith,
      getCommits: () => playerCommits,
      getMenuRenders: () => menuRenders,
      resetCommits: () => {
        playerCommits = 0;
        menuRenders = 0;
      },
      getLastQualityCall: () => lastQualityCall,
      getLastDubCall: () => lastDubCall,
      async unmount() {
        memoObj.type = origMenuRender;
        await React.act(async () => {
          root.unmount();
        });
        container.remove();
      },
    };
  }

  it("produces 0 commits across 240 timeupdate ticks (hidden controls) and flushes DOM when chrome shows", async () => {
    const p = await mountPlayer();
    try {
      // Hide chrome via mouse leaving playerRoot (React maps onPointerLeave from pointerout)
      await React.act(async () => {
        p.playerRoot.dispatchEvent(
          new FakeEvent("pointerout", { bubbles: true, pointerType: "mouse", relatedTarget: dom.doc.body }),
        );
      });
      assert.equal(p.playerRoot.getAttribute("data-chrome"), "off", "Controls should be hidden");

      const widthBeforeHiddenTicks = p.playedBar.style.width;
      p.resetCommits();

      // 240 steady-state timeupdate ticks (200s -> 259.75s, outside segments and nearEnd) + 20 progress ticks
      for (let i = 0; i < 240; i++) {
        await React.act(async () => {
          p.video.currentTime = 200 + i * 0.25;
          p.video.dispatchEvent(new FakeEvent("timeupdate"));
          if (i % 12 === 0) {
            p.video.buffered = { length: 1, start: () => 0, end: () => 300 + i };
            p.video.dispatchEvent(new FakeEvent("progress"));
          }
        });
      }

      assert.equal(p.getCommits(), 0, "Expected 0 EmbeddedPlayer commits across 240 steady-state timeupdate ticks");
      assert.equal(p.getMenuRenders(), 0, "Expected 0 PlaybackMenu renders across 240 steady-state timeupdate ticks");
      assert.equal(
        p.playedBar.style.width,
        widthBeforeHiddenTicks,
        "DOM timeline writes must be skipped while chromeVisible is false",
      );

      // Show chrome -> must immediately flush current video time & buffered range to DOM refs
      await React.act(async () => {
        p.playerRoot.dispatchEvent(new FakeEvent("pointermove", { bubbles: true, pointerType: "mouse" }));
      });
      assert.equal(p.playerRoot.getAttribute("data-chrome"), "on");
      assert.equal(p.seekBar.getAttribute("aria-valuenow"), "260");
      assert.equal(p.seekBar.getAttribute("aria-valuetext"), "4:19 of 24:00");
      assert.ok(
        String(p.playedBar.style.width).startsWith("18.03"),
        `Expected flushed played width ~18.03%, got ${String(p.playedBar.style.width)}`,
      );
      assert.ok(
        String(p.bufferedBar.style.width).startsWith("36.6"),
        `Expected flushed buffered width ~36.6%, got ${String(p.bufferedBar.style.width)}`,
      );
    } finally {
      await p.unmount();
    }
  });

  it("produces 0 commits and 0 getBoundingClientRect calls across 120 seek-bar pointermove events", async () => {
    const p = await mountPlayer();
    try {
      let rectReads = 0;
      p.seekBar._onGetRect = () => {
        rectReads++;
      };

      // Cache rect on pointerenter (or first pointermove if pointerenter wasn't synthesized)
      await React.act(async () => {
        p.seekBar.dispatchEvent(
          new FakeEvent("pointerover", { bubbles: true, pointerType: "mouse", relatedTarget: dom.doc.body }),
        );
      });

      p.resetCommits();
      rectReads = 0;

      for (let i = 0; i < 120; i++) {
        await React.act(async () => {
          p.seekBar.dispatchEvent(
            new FakeEvent("pointermove", { bubbles: true, clientX: 100 + i * 5, pointerType: "mouse" }),
          );
        });
      }

      assert.equal(p.getCommits(), 0, "Expected 0 commits across 120 seek-bar pointermove events");
      assert.equal(p.getMenuRenders(), 0, "Expected 0 PlaybackMenu renders across 120 seek-bar pointermove events");
      assert.ok(rectReads <= 1, `Expected <= 1 getBoundingClientRect() call across 120 pointermoves, got ${rectReads}`);
      assert.equal(p.hoverBubble.style.display, "", "Hover bubble should be visible");

      // Hover inside intro segment (90s..180s -> x = 100 + (120/1440)*600 = 150)
      await React.act(async () => {
        p.seekBar.dispatchEvent(
          new FakeEvent("pointermove", { bubbles: true, clientX: 150, pointerType: "mouse" }),
        );
      });
      assert.equal(p.hoverBubble.style.left, "50px");
      assert.ok(
        p.hoverBubble.textContent.includes("2:00") && p.hoverBubble.textContent.includes("intro (skippable)"),
        `Expected hover bubble to show time and segment label, got: ${p.hoverBubble.textContent}`,
      );

      // ResizeObserver refreshes cached rect when seekBar resizes
      rectReads = 0;
      p.seekBar._rect = { left: 50, top: 0, width: 1200, height: 16, right: 1250, bottom: 16 };
      dom.triggerResize(p.seekBar, 1200);
      assert.equal(rectReads, 1, "ResizeObserver should refresh cached rect");

      await React.act(async () => {
        p.seekBar.dispatchEvent(
          new FakeEvent("pointermove", { bubbles: true, clientX: 650, pointerType: "mouse" }),
        );
      });
      assert.equal(p.hoverBubble.style.left, "600px");
      assert.ok(p.hoverBubble.textContent.includes("12:00"), "Should use updated resized rect");
    } finally {
      await p.unmount();
    }
  });

  it("handles drag scrubbing without timeupdate snap-back and hides touch hover on pointerup/cancel", async () => {
    const p = await mountPlayer();
    try {
      p.video.currentTime = 200;
      await React.act(async () => {
        p.video.dispatchEvent(new FakeEvent("timeupdate"));
      });
      p.resetCommits();

      // Start touch drag at 50% (x=400 -> 720s = 12:00)
      await React.act(async () => {
        p.seekBar.dispatchEvent(
          new FakeEvent("pointerdown", { bubbles: true, clientX: 400, pointerId: 2, pointerType: "touch" }),
        );
      });
      assert.equal(p.getCommits(), 1, "pointerdown should trigger 1 discrete scrubbing commit");
      assert.equal(p.playedBar.style.width, "50%");
      assert.equal(p.thumb.style.left, "50%");
      assert.equal(p.hoverBubble.style.display, "");

      // Incoming timeupdate while dragging must NOT snap thumb back to 200s
      p.resetCommits();
      await React.act(async () => {
        p.video.currentTime = 201;
        p.video.dispatchEvent(new FakeEvent("timeupdate"));
      });
      assert.equal(p.getCommits(), 0);
      assert.equal(p.playedBar.style.width, "50%", "timeupdate must not overwrite active drag scrub");
      assert.equal(p.thumb.style.left, "50%");

      // Drag move to 75% (x=550 -> 1080s = 18:00): 0 commits
      await React.act(async () => {
        p.seekBar.dispatchEvent(
          new FakeEvent("pointermove", { bubbles: true, clientX: 550, pointerId: 2, pointerType: "touch" }),
        );
      });
      assert.equal(p.getCommits(), 0);
      assert.equal(p.playedBar.style.width, "75%");

      // Touch pointerup commits seek, ends scrubbing, and hides hover bubble
      await React.act(async () => {
        p.seekBar.dispatchEvent(
          new FakeEvent("pointerup", { bubbles: true, clientX: 550, pointerId: 2, pointerType: "touch" }),
        );
      });
      assert.equal(p.video.currentTime, 1080);
      assert.equal(p.hoverBubble.style.display, "none", "Non-mouse pointerup must hide hover bubble");

      // pointercancel also hides hover bubble and restores video time
      await React.act(async () => {
        p.seekBar.dispatchEvent(
          new FakeEvent("pointerdown", { bubbles: true, clientX: 250, pointerId: 3, pointerType: "touch" }),
        );
      });
      assert.equal(p.playedBar.style.width, "25%");
      await React.act(async () => {
        p.seekBar.dispatchEvent(new FakeEvent("pointercancel", { bubbles: true, pointerId: 3, pointerType: "touch" }));
      });
      assert.equal(p.hoverBubble.style.display, "none");
      assert.equal(p.playedBar.style.width, "75%", "pointercancel must restore actual video position");
    } finally {
      await p.unmount();
    }
  });

  it("commits only on discrete segment and nearEnd transitions, and resets cleanly on playlistUrl change", async () => {
    const p = await mountPlayer();
    try {
      p.resetCommits();

      // Enter intro segment (90..180)
      await React.act(async () => {
        p.video.currentTime = 95;
        p.video.dispatchEvent(new FakeEvent("timeupdate"));
      });
      assert.equal(p.getCommits(), 1, "Entering intro segment should commit once");
      assert.ok(p.playerRoot.textContent.includes("Skip intro"));

      // Stay inside intro segment -> 0 commits
      p.resetCommits();
      for (let t = 96; t <= 120; t++) {
        await React.act(async () => {
          p.video.currentTime = t;
          p.video.dispatchEvent(new FakeEvent("timeupdate"));
        });
      }
      assert.equal(p.getCommits(), 0, "Steady playback inside intro must produce 0 commits");

      // Leave intro segment -> 1 commit
      await React.act(async () => {
        p.video.currentTime = 180;
        p.video.dispatchEvent(new FakeEvent("timeupdate"));
      });
      assert.equal(p.getCommits(), 1, "Leaving intro segment should commit once");
      assert.equal(p.playerRoot.textContent.includes("Skip intro"), false);

      // Enter credits / nearEnd (1320..1410) -> 1 commit
      p.resetCommits();
      await React.act(async () => {
        p.video.currentTime = 1325;
        p.video.dispatchEvent(new FakeEvent("timeupdate"));
      });
      assert.equal(p.getCommits(), 1, "Entering nearEnd/credits should commit once");
      assert.ok(p.playerRoot.textContent.includes("Play next"));

      // Stay inside credits -> 0 commits
      p.resetCommits();
      for (let t = 1326; t <= 1350; t++) {
        await React.act(async () => {
          p.video.currentTime = t;
          p.video.dispatchEvent(new FakeEvent("timeupdate"));
        });
      }
      assert.equal(p.getCommits(), 0, "Steady playback inside credits must produce 0 commits");

      // Switching playlistUrl resets timeline DOM refs immediately
      await p.renderWith("http://127.0.0.1:9999/ep2.m3u8");
      assert.equal(p.playedBar.style.width, "0%");
      assert.equal(p.bufferedBar.style.width, "0%");
      assert.equal(p.thumb.style.left, "0%");
      assert.equal(p.seekBar.getAttribute("aria-valuenow"), "0");
    } finally {
      await p.unmount();
    }
  });
});
