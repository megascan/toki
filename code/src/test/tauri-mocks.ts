import { vi } from "vitest";

export class MockStore {
  readonly path: string;
  private data: Map<string, unknown>;
  saveCalls = 0;

  constructor(path: string, data: Map<string, unknown>) {
    this.path = path;
    this.data = data;
  }

  async get<T>(key: string): Promise<T | undefined> {
    return this.data.get(key) as T | undefined;
  }

  async set(key: string, value: unknown): Promise<void> {
    this.data.set(key, value);
  }

  async has(key: string): Promise<boolean> {
    return this.data.has(key);
  }

  async delete(key: string): Promise<boolean> {
    return this.data.delete(key);
  }

  async keys(): Promise<string[]> {
    return [...this.data.keys()];
  }

  async save(): Promise<void> {
    this.saveCalls += 1;
  }
}

export const mockStoreFiles = new Map<string, Map<string, unknown>>();
export const mockStoreInstances = new Map<string, MockStore>();

export const StoreMock = {
  load: vi.fn(async (path: string): Promise<MockStore> => {
    let data = mockStoreFiles.get(path);
    if (!data) {
      data = new Map<string, unknown>();
      mockStoreFiles.set(path, data);
    }
    let inst = mockStoreInstances.get(path);
    if (!inst) {
      inst = new MockStore(path, data);
      mockStoreInstances.set(path, inst);
    }
    return inst;
  }),
};

export const invokeMock = vi.fn<(cmd: string, args?: Record<string, unknown>) => Promise<unknown>>();
export const openUrlMock = vi.fn<(url: string) => Promise<void>>(async () => undefined);
export const revealItemInDirMock = vi.fn<(path: string) => Promise<void>>(async () => undefined);

export function resetTauriMocks(): void {
  mockStoreFiles.clear();
  mockStoreInstances.clear();
  StoreMock.load.mockClear();
  invokeMock.mockReset();
  openUrlMock.mockReset();
  openUrlMock.mockResolvedValue(undefined);
  revealItemInDirMock.mockReset();
  revealItemInDirMock.mockResolvedValue(undefined);
}
