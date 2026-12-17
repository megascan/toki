import { vi } from "vitest";
import type { KV } from "@/lib/setup";

type InvokeArgs = Record<string, unknown> | undefined;
type CommandHandler = (args: InvokeArgs) => unknown | Promise<unknown>;

const commandHandlers = new Map<string, CommandHandler>();

/**
 * Shared mock for `@tauri-apps/api/core`'s `invoke`.
 * Register per-command handlers with `mockTauriCommand(cmd, handler)`.
 */
export const mockInvoke = vi.fn(async (cmd: string, args?: Record<string, unknown>): Promise<unknown> => {
  const handler = commandHandlers.get(cmd);
  if (!handler) {
    throw new Error(`Unhandled Tauri invoke command in test: "${cmd}"`);
  }
  return handler(args);
});

export function mockTauriCommand(cmd: string, handler: CommandHandler): void {
  commandHandlers.set(cmd, handler);
}

/**
 * In-memory implementation of `@tauri-apps/plugin-store`'s `Store` class,
 * keyed by store filename (e.g. `toki-local.json`).
 */
export class MockStore {
  readonly path: string;
  private readonly data = new Map<string, unknown>();
  saveCount = 0;

  constructor(path: string) {
    this.path = path;
  }

  async get<T>(key: string): Promise<T | undefined> {
    return this.data.get(key) as T | undefined;
  }

  async set(key: string, value: unknown): Promise<void> {
    this.data.set(key, value);
  }

  async delete(key: string): Promise<boolean> {
    return this.data.delete(key);
  }

  async has(key: string): Promise<boolean> {
    return this.data.has(key);
  }

  async clear(): Promise<void> {
    this.data.clear();
  }

  async keys(): Promise<string[]> {
    return [...this.data.keys()];
  }

  async values<T>(): Promise<T[]> {
    return [...this.data.values()] as T[];
  }

  async entries<T>(): Promise<Array<[string, T]>> {
    return [...this.data.entries()] as Array<[string, T]>;
  }

  async length(): Promise<number> {
    return this.data.size;
  }

  async save(): Promise<void> {
    this.saveCount++;
  }

  async reload(): Promise<void> {
    // No-op in memory.
  }

  async close(): Promise<void> {
    // No-op in memory.
  }
}

const stores = new Map<string, MockStore>();

export function getMockStore(path: string): MockStore {
  let store = stores.get(path);
  if (!store) {
    store = new MockStore(path);
    stores.set(path, store);
  }
  return store;
}

export const mockStoreLoad = vi.fn(async (path: string): Promise<MockStore> => getMockStore(path));

/** Toggle whether `inTauri()` detects a desktop Tauri runtime. */
export function setTauriMode(enabled: boolean): void {
  if (typeof window === "undefined") return;
  const win = window as Window & { __TAURI_INTERNALS__?: Record<string, unknown> };
  if (enabled) {
    win.__TAURI_INTERNALS__ = {};
  } else {
    delete win.__TAURI_INTERNALS__;
  }
}

/** Clear all Tauri command stubs, in-memory stores, and desktop runtime flags. */
export function resetTauriMocks(): void {
  commandHandlers.clear();
  mockInvoke.mockClear();
  stores.clear();
  mockStoreLoad.mockClear();
  setTauriMode(false);
}

/** Lightweight in-memory KV storage matching `Storage` / `KV` for pure unit tests. */
export function createMemoryStorage(initial: Record<string, string> = {}): KV & {
  removeItem(key: string): void;
  clear(): void;
  snapshot(): Record<string, string>;
} {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem(key: string): string | null {
      return map.has(key) ? (map.get(key) ?? null) : null;
    },
    setItem(key: string, value: string): void {
      map.set(key, String(value));
    },
    removeItem(key: string): void {
      map.delete(key);
    },
    clear(): void {
      map.clear();
    },
    snapshot(): Record<string, string> {
      return Object.fromEntries(map.entries());
    },
  };
}
