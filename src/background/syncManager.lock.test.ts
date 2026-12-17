// Only one sync pass at a time, however long the pass takes.
// Boundary mocks: webextension-polyfill + raindropApi.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { STORAGE_KEYS, DEFAULT_SYNC_SETTINGS, type FolderMapping } from "../types/storage";
import { computeBookmarkHash } from "../utils/hash";

const { store, browserMock, api } = vi.hoisted(() => ({
  store: {} as Record<string, unknown>,
  browserMock: {
    storage: { local: { get: vi.fn(), set: vi.fn(), remove: vi.fn(), clear: vi.fn() } },
    bookmarks: {
      get: vi.fn(),
      getChildren: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      removeTree: vi.fn(),
    },
  },
  api: {
    getAllCollections: vi.fn(),
    getAllRaindropsInCollection: vi.fn(),
    getCollection: vi.fn(),
    getRaindrop: vi.fn(),
    createCollection: vi.fn(),
    createRaindrops: vi.fn(),
    deleteCollection: vi.fn(),
  },
}));

vi.mock("webextension-polyfill", () => ({ default: browserMock }));
vi.mock("./raindropApi", () => api);

import { resetLocalState } from "./storage";
import { performFullResync, performInitialSync, reconcileAllMappings } from "./syncManager";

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
  browserMock.storage.local.clear.mockImplementation(async () => {
    for (const key of Object.keys(store)) delete store[key];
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

// Synced pairs whose raindrops are gone: a pass checks each by id, then removes its bookmark.
function deletedRaindrops(count: number, checkTakes = 0): void {
  const ids = Array.from({ length: count }, (_, i) => i + 1);
  store[STORAGE_KEYS.BOOKMARK_LINKS] = ids.map((id) => ({
    id: `link-${id}`,
    firefoxId: `b${id}`,
    raindropId: id,
    url: `https://example.com/${id}`,
    title: `Item ${id}`,
    lastModified: 0,
    contentHash: computeBookmarkHash(`https://example.com/${id}`, `Item ${id}`),
    syncStatus: "synced",
    mappingId: "source",
  }));
  browserMock.bookmarks.getChildren.mockResolvedValue(
    ids.map((id) => ({ id: `b${id}`, title: `Item ${id}`, url: `https://example.com/${id}` }))
  );
  api.getRaindrop.mockImplementation(
    () => new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error("not found"), { status: 404 })), checkTakes * MINUTE))
  );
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

    await vi.advanceTimersByTimeAsync(4.9 * MINUTE);
    await reconcileAllMappings();
    expect(api.getAllCollections).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(0.1 * MINUTE);
    await reconcileAllMappings();
    expect(api.getAllCollections).toHaveBeenCalledTimes(1);
  });
});

describe("a pass that never ends", () => {
  it("stops blocking the next one after about an hour", async () => {
    browserMock.bookmarks.getChildren.mockReturnValue(new Promise(() => {}));
    void reconcileAllMappings();
    await vi.advanceTimersByTimeAsync(62 * MINUTE);
    await reconcileAllMappings();
    expect(api.getAllCollections).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    void reconcileAllMappings();
    await vi.advanceTimersByTimeAsync(1);
    expect(api.getAllCollections).toHaveBeenCalledTimes(2);
  });
});

describe("a pass that keeps working for more than an hour", () => {
  it("still keeps a second pass from starting", async () => {
    deletedRaindrops(90, 1);
    const first = reconcileAllMappings();

    await vi.advanceTimersByTimeAsync(80 * MINUTE);
    await reconcileAllMappings();
    expect(api.getAllCollections).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect((await first).deletedInBrowser).toBe(90);
  });

  it("counts reading the next folder as work", async () => {
    const [mapping] = store[STORAGE_KEYS.FOLDER_MAPPINGS] as FolderMapping[];
    store[STORAGE_KEYS.FOLDER_MAPPINGS] = Array.from({ length: 90 }, (_, i) => ({ ...mapping, id: `m${i}` }));
    readTakes(1);
    void reconcileAllMappings();

    await vi.advanceTimersByTimeAsync(80 * MINUTE);
    await reconcileAllMappings();

    expect(api.getAllCollections).toHaveBeenCalledTimes(1);
  });
});

describe("a pass that another one has replaced", () => {
  it("changes nothing and leaves the lock of the other one in place", async () => {
    deletedRaindrops(1);
    readTakes(70);
    const hung = reconcileAllMappings().catch((error) => String(error));
    await vi.advanceTimersByTimeAsync(66 * MINUTE);
    readTakes(20);
    void reconcileAllMappings();
    await vi.advanceTimersByTimeAsync(1);
    expect(api.getAllCollections).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(5 * MINUTE);

    expect(await hung).toContain("The sync was stopped");
    expect(browserMock.bookmarks.remove).not.toHaveBeenCalled();
    expect(store[STORAGE_KEYS.BOOKMARK_LINKS]).toHaveLength(1);
    expect(store).not.toHaveProperty(STORAGE_KEYS.SYNC_STATS);
    await reconcileAllMappings();
    expect(api.getAllCollections).toHaveBeenCalledTimes(2);
  });
});

describe("a pass that loses its lock right before a change", () => {
  const notFound = Object.assign(new Error("Bookmark not found"), { status: 404 });
  const bookmark = { id: "b1", title: "Item", url: "https://example.com/1" };
  const raindrop = { _id: 1, title: "Other title", link: "https://example.com/1" };
  const loseLock = () => {
    store["reconcile_lock"] = { id: "another pass", timestamp: Date.now() };
  };
  // Folder children are read twice: by the folder walk, then by the bookmark snapshot.
  const loseLockAfterSnapshot = (children: unknown[]) =>
    browserMock.bookmarks.getChildren.mockResolvedValueOnce([]).mockImplementationOnce(async () => {
      loseLock();
      return children;
    });

  it.each<[string, () => void, () => unknown]>([
    [
      "deleting a collection",
      () =>
        browserMock.bookmarks.get.mockImplementation(async () => {
          loseLock();
          throw notFound;
        }),
      () => api.deleteCollection,
    ],
    [
      "deleting a browser folder",
      () => {
        api.getAllCollections.mockResolvedValue([{ _id: 7, title: "other", parent: null }]);
        api.getCollection.mockImplementation(async () => {
          loseLock();
          throw notFound;
        });
      },
      () => browserMock.bookmarks.removeTree,
    ],
    [
      "creating a collection",
      () =>
        browserMock.bookmarks.getChildren.mockImplementation(async () => {
          loseLock();
          return [{ id: "sub", title: "Sub" }];
        }),
      () => api.createCollection,
    ],
    [
      "creating a nested collection",
      () => {
        api.createCollection.mockResolvedValue({ _id: 43, title: "Sub", parent: { $id: 42 } });
        browserMock.bookmarks.getChildren.mockResolvedValueOnce([{ id: "sub", title: "Sub" }]).mockImplementationOnce(async () => {
          api.createCollection.mockClear();
          loseLock();
          return [{ id: "sub-2", title: "Sub 2" }];
        });
      },
      () => api.createCollection,
    ],
    [
      "creating a browser folder",
      () => {
        api.getAllCollections.mockResolvedValue([
          { _id: 42, title: "source", parent: null },
          { _id: 43, title: "Sub", parent: { $id: 42 } },
        ]);
        browserMock.bookmarks.getChildren.mockImplementation(async () => {
          loseLock();
          return [];
        });
      },
      () => browserMock.bookmarks.create,
    ],
    [
      "checking a missing raindrop",
      () => {
        deletedRaindrops(1);
        loseLockAfterSnapshot([{ ...bookmark, title: "Item 1" }]);
      },
      () => api.getRaindrop,
    ],
    [
      "removing a bookmark",
      () => {
        deletedRaindrops(1);
        api.getRaindrop.mockImplementation(async () => {
          loseLock();
          throw notFound;
        });
      },
      () => browserMock.bookmarks.remove,
    ],
    [
      "renaming a matched bookmark",
      () => {
        api.getAllRaindropsInCollection.mockResolvedValue([raindrop]);
        loseLockAfterSnapshot([bookmark]);
      },
      () => browserMock.bookmarks.update,
    ],
    ["creating raindrops", () => loseLockAfterSnapshot([bookmark]), () => api.createRaindrops],
    [
      "creating a bookmark",
      () => {
        api.getAllRaindropsInCollection.mockResolvedValue([raindrop]);
        loseLockAfterSnapshot([]);
      },
      () => browserMock.bookmarks.create,
    ],
  ])("stops before %s", async (_change, prepare, change) => {
    prepare();

    await expect(reconcileAllMappings()).rejects.toThrow("The sync was stopped");

    expect(change()).not.toHaveBeenCalled();
    expect(store).not.toHaveProperty(STORAGE_KEYS.SYNC_STATS);
    expect(store["reconcile_lock"]).toMatchObject({ id: "another pass" });
  });

  it("saves no link for the raindrops it has just created", async () => {
    browserMock.bookmarks.getChildren.mockResolvedValue([bookmark]);
    api.createRaindrops.mockImplementation(async () => {
      loseLock();
      return [raindrop];
    });

    await expect(reconcileAllMappings()).rejects.toThrow("The sync was stopped");

    expect(store[STORAGE_KEYS.BOOKMARK_LINKS] ?? []).toEqual([]);
  });

  it("saves no mapping for the collection it has just created", async () => {
    browserMock.bookmarks.getChildren.mockResolvedValue([{ id: "sub", title: "Sub" }]);
    api.createCollection.mockImplementation(async () => {
      loseLock();
      return { _id: 43, title: "Sub", parent: { $id: 42 } };
    });

    await expect(reconcileAllMappings()).rejects.toThrow("The sync was stopped");

    expect(store[STORAGE_KEYS.FOLDER_MAPPINGS]).toHaveLength(1);
  });

  it("a first sync of a new mapping stops too", async () => {
    browserMock.bookmarks.getChildren.mockImplementation(async () => {
      loseLock();
      return [{ id: "sub", title: "Sub" }];
    });

    await expect(performInitialSync((store[STORAGE_KEYS.FOLDER_MAPPINGS] as FolderMapping[])[0])).rejects.toThrow("The sync was stopped");

    expect(api.createCollection).not.toHaveBeenCalled();
  });

  it("does not report a failure", async () => {
    api.getAllCollections.mockImplementation(async () => {
      loseLock();
      throw new Error("offline");
    });

    await expect(reconcileAllMappings()).rejects.toThrow();

    expect(store).not.toHaveProperty(STORAGE_KEYS.SYNC_STATS);
    expect(store).not.toHaveProperty(STORAGE_KEYS.SYNC_ERRORS);
  });

  it("does not report a result", async () => {
    loseLockAfterSnapshot([]);

    await expect(reconcileAllMappings()).rejects.toThrow("The sync was stopped");

    expect(store).not.toHaveProperty(STORAGE_KEYS.SYNC_STATS);
  });

  it("a full resync is not recorded as done", async () => {
    loseLockAfterSnapshot([]);

    await expect(performFullResync()).rejects.toThrow("The sync was stopped");

    expect((store[STORAGE_KEYS.SYNC_SETTINGS] as { lastFullSync: number }).lastFullSync).toBe(0);
  });
});

describe("two passes that start at the same moment", () => {
  it("only one of them runs", async () => {
    const results = await Promise.all([reconcileAllMappings(), reconcileAllMappings()]);

    expect(results.filter((result) => result.busy)).toHaveLength(1);
    expect(api.getAllCollections).toHaveBeenCalledTimes(1);
  });

  it("only one of them runs when the storage saves the second lock later", async () => {
    let lockWrites = 0;
    const write = browserMock.storage.local.set.getMockImplementation()!;
    browserMock.storage.local.set.mockImplementation(async (items: Record<string, unknown>) => {
      if ("reconcile_lock" in items && ++lockWrites === 2) await new Promise((resolve) => setTimeout(resolve, 1000));
      return write(items);
    });

    const passes = Promise.all([reconcileAllMappings(), reconcileAllMappings()]);
    await vi.advanceTimersByTimeAsync(2000);

    expect((await passes).filter((result) => result.busy)).toHaveLength(1);
    expect(api.getAllCollections).toHaveBeenCalledTimes(1);
  });
});

describe("the computer slept during a pass", () => {
  it("the pass keeps its lock after waking up", async () => {
    readTakes(20);
    void reconcileAllMappings();
    await vi.advanceTimersByTimeAsync(3.5 * MINUTE);

    vi.setSystemTime(Date.now() + 90 * MINUTE);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await reconcileAllMappings();

    expect(api.getAllCollections).toHaveBeenCalledTimes(1);
  });
});

describe("Disconnect during a pass", () => {
  it("stops the pass and leaves the cleared storage empty", async () => {
    deletedRaindrops(3);
    readTakes(3);
    const pass = reconcileAllMappings().catch((error) => String(error));
    await vi.advanceTimersByTimeAsync(0.5 * MINUTE);
    void resetLocalState();

    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(await pass).toContain("The sync was stopped");

    expect(browserMock.bookmarks.remove).not.toHaveBeenCalled();
    expect(store).toEqual({});
  });

  it("stops the pass even when the lock is being renewed at that moment", async () => {
    deletedRaindrops(3);
    readTakes(3);
    const pass = reconcileAllMappings().catch((error) => String(error));
    await vi.advanceTimersByTimeAsync(0.5 * MINUTE);
    browserMock.storage.local.get.mockImplementationOnce(async (key: string) => {
      const lock = store[key];
      await new Promise((resolve) => setTimeout(resolve, 0.2 * MINUTE));
      return { [key]: lock };
    });
    await vi.advanceTimersByTimeAsync(0.6 * MINUTE);
    void resetLocalState();

    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(await pass).toContain("The sync was stopped");

    expect(browserMock.bookmarks.remove).not.toHaveBeenCalled();
    expect(store).toEqual({});
  });
});

describe("a request to sync while a pass runs", () => {
  beforeEach(async () => {
    deletedRaindrops(1);
    readTakes(10);
    void reconcileAllMappings();
    await vi.advanceTimersByTimeAsync(MINUTE);
  });

  it("is reported as busy", async () => {
    expect((await reconcileAllMappings()).busy).toBe(true);
  });

  it("a full resync keeps the links and does not report success", async () => {
    const result = await performFullResync();

    expect(result).toMatchObject({ success: false, busy: true });
    expect(store[STORAGE_KEYS.BOOKMARK_LINKS]).toHaveLength(1);
    expect((store[STORAGE_KEYS.SYNC_SETTINGS] as { lastFullSync: number }).lastFullSync).toBe(0);
  });

  it("a first sync of a new mapping creates no collections", async () => {
    browserMock.bookmarks.getChildren.mockResolvedValue([{ id: "sub", title: "Sub" }]);

    const result = await performInitialSync((store[STORAGE_KEYS.FOLDER_MAPPINGS] as FolderMapping[])[0]);

    expect(result.busy).toBe(true);
    expect(api.createCollection).not.toHaveBeenCalled();
  });
});

describe("a full resync when no pass runs", () => {
  it("builds the links again", async () => {
    deletedRaindrops(1);
    api.getAllRaindropsInCollection.mockResolvedValue([{ _id: 1, title: "Item 1", link: "https://example.com/1" }]);

    const result = await performFullResync();

    expect(result).toMatchObject({ success: true, results: [{ matched: 1 }] });
    expect(store[STORAGE_KEYS.BOOKMARK_LINKS]).toHaveLength(1);
    expect((store[STORAGE_KEYS.BOOKMARK_LINKS] as { id: string }[])[0].id).not.toBe("link-1");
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

  it("leaves no lock behind when an early renewal is still being written", async () => {
    let delay = 5 * MINUTE;
    readTakes(4.5);
    const pass = reconcileAllMappings();
    await vi.advanceTimersByTimeAsync(0.5 * MINUTE);
    const write = browserMock.storage.local.set.getMockImplementation()!;
    browserMock.storage.local.set.mockImplementation(async (items: Record<string, unknown>) => {
      if ("reconcile_lock" in items && delay) {
        const wait = delay;
        delay = 0;
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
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
