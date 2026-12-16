// Only one sync pass at a time, however long the pass takes.
// Boundary mocks: webextension-polyfill + raindropApi.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { STORAGE_KEYS, DEFAULT_SYNC_SETTINGS } from "../types/storage";

const { store, browserMock, api } = vi.hoisted(() => ({
  store: {} as Record<string, unknown>,
  browserMock: {
    storage: { local: { get: vi.fn(), set: vi.fn(), remove: vi.fn() } },
    bookmarks: { get: vi.fn(), getChildren: vi.fn() },
  },
  api: { getAllCollections: vi.fn(), getAllRaindropsInCollection: vi.fn() },
}));

vi.mock("webextension-polyfill", () => ({ default: browserMock }));
vi.mock("./raindropApi", () => api);

import { reconcileAllMappings } from "./syncManager";

const MINUTE = 60 * 1000;

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  for (const key of Object.keys(store)) delete store[key];
  store[STORAGE_KEYS.SYNC_SETTINGS] = { ...DEFAULT_SYNC_SETTINGS, enabled: true };
  store[STORAGE_KEYS.FOLDER_MAPPINGS] = [
    {
      id: "source",
      firefoxFolderId: "folder-source",
      raindropCollectionId: 42,
      folderName: "source",
      raindropCollectionName: "source",
      depth: 0,
      lastSync: 0,
    },
  ];
  browserMock.storage.local.get.mockImplementation(async (key: string) => (key in store ? { [key]: store[key] } : {}));
  browserMock.storage.local.set.mockImplementation(async (items: Record<string, unknown>) => {
    Object.assign(store, items);
  });
  browserMock.storage.local.remove.mockImplementation(async (key: string) => {
    delete store[key];
  });
  browserMock.bookmarks.get.mockImplementation(async (id: string) => [{ id, title: "source" }]);
  browserMock.bookmarks.getChildren.mockResolvedValue([]);
  api.getAllCollections.mockResolvedValue([{ _id: 42, title: "source", parent: null }]);
  api.getAllRaindropsInCollection.mockResolvedValue([]);
});

afterEach(() => vi.useRealTimers());

function readTakes(minutes: number): void {
  api.getAllRaindropsInCollection.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve([]), minutes * MINUTE)));
}

describe("a pass that takes longer than five minutes", () => {
  it("keeps a second pass from starting until it ends", async () => {
    readTakes(12);
    const first = reconcileAllMappings();

    await vi.advanceTimersByTimeAsync(11 * MINUTE);
    const second = reconcileAllMappings();
    await vi.advanceTimersByTimeAsync(1);
    expect(api.getAllCollections).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(MINUTE);
    await Promise.all([first, second]);
    readTakes(0);
    const next = reconcileAllMappings();
    await vi.advanceTimersByTimeAsync(1);
    await next;
    expect(api.getAllCollections).toHaveBeenCalledTimes(2);
  });
});

describe("a pass that was interrupted", () => {
  it("blocks the next one for five minutes, not longer", async () => {
    store["reconcile_lock"] = { timestamp: Date.now() };

    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    await reconcileAllMappings();
    expect(api.getAllCollections).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(MINUTE);
    await reconcileAllMappings();
    expect(api.getAllCollections).toHaveBeenCalledTimes(1);
  });
});

describe("a pass that never ends", () => {
  it("stops blocking the next one after about an hour", async () => {
    browserMock.bookmarks.getChildren.mockReturnValue(new Promise(() => {}));
    void reconcileAllMappings();
    await vi.advanceTimersByTimeAsync(50 * MINUTE);
    await reconcileAllMappings();
    expect(api.getAllCollections).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    void reconcileAllMappings();
    await vi.advanceTimersByTimeAsync(1);
    expect(api.getAllCollections).toHaveBeenCalledTimes(2);
  });
});

describe("a finished pass", () => {
  it.each([
    ["succeeded", () => {}],
    ["failed", () => api.getAllCollections.mockRejectedValue(new Error("offline"))],
  ])("leaves no lock behind when it %s", async (_case, prepare) => {
    prepare();

    await reconcileAllMappings().catch(() => {});
    await vi.advanceTimersByTimeAsync(10 * MINUTE);

    expect(store).not.toHaveProperty("reconcile_lock");
  });

  it("leaves no lock behind when a renewal is still being written", async () => {
    readTakes(4.5);
    const pass = reconcileAllMappings();
    await vi.advanceTimersByTimeAsync(0.5 * MINUTE);
    const write = browserMock.storage.local.set.getMockImplementation()!;
    browserMock.storage.local.set.mockImplementation(async (items: Record<string, unknown>) => {
      if ("reconcile_lock" in items) await new Promise((resolve) => setTimeout(resolve, MINUTE));
      return write(items);
    });

    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    await pass;

    expect(store).not.toHaveProperty("reconcile_lock");
  });

  it("leaves no lock behind when a renewal fails", async () => {
    readTakes(4.5);
    const pass = reconcileAllMappings();
    await vi.advanceTimersByTimeAsync(0.5 * MINUTE);
    const write = browserMock.storage.local.set.getMockImplementation()!;
    browserMock.storage.local.set.mockImplementation(async (items: Record<string, unknown>) => {
      if ("reconcile_lock" in items) throw new Error("storage is full");
      return write(items);
    });

    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    await pass;

    expect(store).not.toHaveProperty("reconcile_lock");
  });
});
