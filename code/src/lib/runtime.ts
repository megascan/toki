/**
 * Shared runtime boundary for Tauri plugins, browser storage, timers, and XML
 * parsing. Production code uses lazy Tauri imports and standard Web APIs; unit
 * tests can swap any capability via `setRuntimeAdapter` and restore defaults
 * with `resetRuntimeAdapter`.
 */

export type RuntimeStore = {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  has(key: string): Promise<boolean>;
  delete(key: string): Promise<boolean>;
  keys(): Promise<string[]>;
  entries<T = unknown>(): Promise<Array<[key: string, value: T]>>;
  save(): Promise<void>;
};

export type RuntimeStorage = Pick<Storage, "getItem" | "setItem" | "removeItem"> & {
  key?: (index: number) => string | null;
  readonly length?: number;
};

export type TimerId = ReturnType<typeof setTimeout> | number;

export type FileSrcConverter = (filePath: string, protocol?: string) => string;

export type RuntimeAdapter = {
  inTauri: () => boolean;
  loadStore: (path: string) => Promise<RuntimeStore>;
  invoke: <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  convertFileSrc: FileSrcConverter;
  getLocalStorage: () => RuntimeStorage | null;
  setTimeout: (fn: () => void, ms: number) => TimerId;
  clearTimeout: (id: TimerId | undefined) => void;
  parseXml: (text: string, mimeType?: DOMParserSupportedType) => Document;
};

type TauriWindow = {
  __TAURI_INTERNALS__?: {
    convertFileSrc?: FileSrcConverter;
  };
};

let overrides: Partial<RuntimeAdapter> = {};
let cachedConvertFileSrc: FileSrcConverter | null = null;
let convertFileSrcLoading: Promise<void> | null = null;

function defaultInTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function defaultLoadStore(path: string): Promise<RuntimeStore> {
  const { Store } = await import("@tauri-apps/plugin-store");
  return Store.load(path);
}

async function defaultInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

function defaultConvertFileSrc(filePath: string, protocol = "asset"): string {
  if (cachedConvertFileSrc) {
    return cachedConvertFileSrc(filePath, protocol);
  }
  const internals =
    typeof window !== "undefined" ? (window as unknown as TauriWindow).__TAURI_INTERNALS__ : undefined;
  if (typeof internals?.convertFileSrc === "function") {
    void preloadConvertFileSrc();
    return internals.convertFileSrc(filePath, protocol);
  }
  return filePath;
}

function defaultGetLocalStorage(): RuntimeStorage | null {
  try {
    return typeof globalThis !== "undefined" && "localStorage" in globalThis && globalThis.localStorage
      ? globalThis.localStorage
      : null;
  } catch {
    return null;
  }
}

function defaultSetTimeout(fn: () => void, ms: number): TimerId {
  return globalThis.setTimeout(fn, ms);
}

function defaultClearTimeout(id: TimerId | undefined): void {
  if (id !== undefined) {
    globalThis.clearTimeout(id as ReturnType<typeof setTimeout>);
  }
}

function defaultParseXml(text: string, mimeType: DOMParserSupportedType = "application/xml"): Document {
  if (typeof DOMParser === "undefined") {
    throw new Error("DOMParser is not available in this runtime.");
  }
  return new DOMParser().parseFromString(text, mimeType);
}

/** Pre-register a synchronous `convertFileSrc` implementation (e.g. from bootstrap or tests). */
export function registerConvertFileSrc(converter: FileSrcConverter | null): void {
  cachedConvertFileSrc = converter;
}

/** Lazily load and cache `@tauri-apps/api/core`'s `convertFileSrc` when running in Tauri. */
export function preloadConvertFileSrc(): Promise<void> {
  if (cachedConvertFileSrc) return Promise.resolve();
  if (!convertFileSrcLoading) {
    convertFileSrcLoading = import("@tauri-apps/api/core")
      .then((mod) => {
        cachedConvertFileSrc = mod.convertFileSrc;
      })
      .catch(() => {
        // Outside Tauri or unavailable; leave fallback in place.
      })
      .finally(() => {
        convertFileSrcLoading = null;
      });
  }
  return convertFileSrcLoading;
}

export function runtimeInTauri(): boolean {
  return overrides.inTauri ? overrides.inTauri() : defaultInTauri();
}

export function runtimeLoadStore(path: string): Promise<RuntimeStore> {
  return overrides.loadStore ? overrides.loadStore(path) : defaultLoadStore(path);
}

export function runtimeInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  return overrides.invoke ? overrides.invoke<T>(cmd, args) : defaultInvoke<T>(cmd, args);
}

export function runtimeConvertFileSrc(filePath: string, protocol = "asset"): string {
  return overrides.convertFileSrc
    ? overrides.convertFileSrc(filePath, protocol)
    : defaultConvertFileSrc(filePath, protocol);
}

export function runtimeLocalStorage(): RuntimeStorage | null {
  return overrides.getLocalStorage ? overrides.getLocalStorage() : defaultGetLocalStorage();
}

export function runtimeSetTimeout(fn: () => void, ms: number): TimerId {
  return overrides.setTimeout ? overrides.setTimeout(fn, ms) : defaultSetTimeout(fn, ms);
}

export function runtimeClearTimeout(id: TimerId | undefined): void {
  if (overrides.clearTimeout) {
    overrides.clearTimeout(id);
  } else {
    defaultClearTimeout(id);
  }
}

export function runtimeParseXml(text: string, mimeType: DOMParserSupportedType = "application/xml"): Document {
  return overrides.parseXml ? overrides.parseXml(text, mimeType) : defaultParseXml(text, mimeType);
}

/** Override one or more runtime capabilities (intended for tests). */
export function setRuntimeAdapter(next: Partial<RuntimeAdapter>): void {
  overrides = { ...overrides, ...next };
}

/** Restore all runtime capabilities to their production defaults (intended for tests). */
export function resetRuntimeAdapter(): void {
  overrides = {};
  cachedConvertFileSrc = null;
  convertFileSrcLoading = null;
}
