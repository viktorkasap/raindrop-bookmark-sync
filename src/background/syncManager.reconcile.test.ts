// Tests for the unified three-way reconcile engine.
// Boundary mocks mirror syncManager.test.ts: webextension-polyfill + raindropApi.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { FolderMapping, BookmarkLink } from "../types/storage";
import type { Collection, Raindrop } from "../types/raindrop";
import { STORAGE_KEYS, DEFAULT_SYNC_SETTINGS } from "../types/storage";
import { computeBookmarkHash, computeRaindropHash, hashString, normalizeUrl } from "../utils/hash";

const { store, browserMock, api } = vi.hoisted(() => {
  const store: Record<string, unknown> = {};
  const browserMock = {
    storage: {
      local: {
        get: vi.fn(async (key: string) => (key in store ? { [key]: store[key] } : {})),
        set: vi.fn(async (items: Record<string, unknown>) => {
          Object.assign(store, items);
        }),
        remove: vi.fn(async (key: string) => {
          delete store[key];
        }),
      },
    },
    bookmarks: {
      get: vi.fn(async (id: string) => [{ id, title: "x" }]),
      getChildren: vi.fn(async (_id: string): Promise<{ id: string; title: string; parentId?: string; url?: string }[]> => []),
      create: vi.fn(),
      update: vi.fn(),
      move: vi.fn(),
      remove: vi.fn(async () => {}),
      removeTree: vi.fn(async () => {}),
    },
    alarms: {
      get: vi.fn(async () => undefined),
      create: vi.fn(),
      clear: vi.fn(),
    },
  };
  const api = {
    getAllCollections: vi.fn(),
    getAllRaindropsInCollection: vi.fn(),
    createRaindrop: vi.fn(),
    createRaindrops: vi.fn(),
    createCollection: vi.fn(),
    updateRaindrop: vi.fn(),
    deleteRaindrop: vi.fn(),
    deleteCollection: vi.fn(),
    getCollection: vi.fn(),
    getRaindrop: vi.fn(),
    getCurrentUser: vi.fn(),
  };
  return { store, browserMock, api };
});

vi.mock("webextension-polyfill", () => ({ default: browserMock }));
vi.mock("./raindropApi", () => api);

import { reconcileAllMappings } from "./syncManager";
import { isSyncInProgress } from "./bookmarkListeners";

// ---- Fixtures ----

function collection(partial: Partial<Collection> & { _id: number }): Collection {
  return { title: `c${partial._id}`, parent: null, ...partial } as Collection;
}

function raindrop(partial: Partial<Raindrop> & { _id: number; link: string; title: string }): Raindrop {
  return { collection: { $id: 42 }, ...partial } as unknown as Raindrop;
}

const mapping: FolderMapping = {
  id: "m1",
  firefoxFolderId: "ff-folder-1",
  raindropCollectionId: 42,
  folderName: "Work",
  raindropCollectionName: "Work",
  depth: 0,
  lastSync: 0,
};

const syncedHash = computeBookmarkHash("https://example.com/", "Example");

const link: BookmarkLink = {
  id: "l1",
  firefoxId: "ff-bm-1",
  raindropId: 7,
  url: "https://example.com/",
  title: "Example",
  lastModified: 0,
  contentHash: syncedHash,
  syncStatus: "synced",
  mappingId: "m1",
};

const browserBookmark = {
  id: "ff-bm-1",
  title: "Example",
  url: "https://example.com/",
  parentId: "ff-folder-1",
};

function seedStorage(): void {
  store[STORAGE_KEYS.SYNC_SETTINGS] = { ...DEFAULT_SYNC_SETTINGS, enabled: true };
  store[STORAGE_KEYS.FOLDER_MAPPINGS] = [mapping];
  store[STORAGE_KEYS.BOOKMARK_LINKS] = [link];
}

beforeEach(() => {
  vi.resetAllMocks();
  api.getRaindrop.mockRejectedValue(Object.assign(new Error("Not found"), { status: 404 }));
  browserMock.storage.local.get.mockImplementation(async (key: string) => (key in store ? { [key]: store[key] } : {}));
  browserMock.storage.local.set.mockImplementation(async (items: Record<string, unknown>) => {
    Object.assign(store, items);
  });
  browserMock.storage.local.remove.mockImplementation(async (key: string) => {
    delete store[key];
  });
  browserMock.bookmarks.get.mockImplementation(async (id: string) => [{ id, title: "x" }]);
  browserMock.bookmarks.getChildren.mockResolvedValue([]);
  browserMock.bookmarks.remove.mockResolvedValue(undefined);
  browserMock.bookmarks.removeTree.mockResolvedValue(undefined);

  for (const key of Object.keys(store)) delete store[key];
  seedStorage();
});

// ---- Steps 2-4: linked-bookmark direction ----

describe("reconcileAllMappings — direction per linked bookmark", () => {
  it("pushes a browser-side edit to Raindrop (raindrop unchanged)", async () => {
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 })]);
    api.getAllRaindropsInCollection.mockResolvedValue([raindrop({ _id: 7, link: "https://example.com/", title: "Example" })]);
    browserMock.bookmarks.getChildren.mockResolvedValue([{ ...browserBookmark, title: "Example v2" }]);

    const result = await reconcileAllMappings();

    expect(api.updateRaindrop).toHaveBeenCalledWith(7, {
      link: "https://example.com/",
      title: "Example v2",
    });
    expect(result.pushed).toBe(1);
    expect(browserMock.bookmarks.update).not.toHaveBeenCalled();
    const links = store[STORAGE_KEYS.BOOKMARK_LINKS] as BookmarkLink[];
    expect(links[0].contentHash).toBe(computeBookmarkHash("https://example.com/", "Example v2"));
    expect(links[0].title).toBe("Example v2");
  });

  it("pulls a Raindrop-side edit into the browser (browser unchanged)", async () => {
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 })]);
    api.getAllRaindropsInCollection.mockResolvedValue([raindrop({ _id: 7, link: "https://example.com/", title: "Example v9" })]);
    browserMock.bookmarks.getChildren.mockResolvedValue([browserBookmark]);

    const result = await reconcileAllMappings();

    expect(browserMock.bookmarks.update).toHaveBeenCalledWith("ff-bm-1", {
      title: "Example v9",
      url: "https://example.com/",
    });
    expect(api.updateRaindrop).not.toHaveBeenCalled();
    expect(result.pulled).toBe(1);
    const links = store[STORAGE_KEYS.BOOKMARK_LINKS] as BookmarkLink[];
    expect(links[0].contentHash).toBe(computeRaindropHash("https://example.com/", "Example v9"));
  });

  it("both sides changed → conflict → Raindrop wins", async () => {
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 })]);
    api.getAllRaindropsInCollection.mockResolvedValue([raindrop({ _id: 7, link: "https://example.com/", title: "Raindrop title" })]);
    browserMock.bookmarks.getChildren.mockResolvedValue([{ ...browserBookmark, title: "Browser title" }]);

    const result = await reconcileAllMappings();

    expect(browserMock.bookmarks.update).toHaveBeenCalledWith("ff-bm-1", {
      title: "Raindrop title",
      url: "https://example.com/",
    });
    expect(api.updateRaindrop).not.toHaveBeenCalled();
    expect(result.pulled).toBe(1);
    expect(result.pushed).toBe(0);
  });
});

// ---- Step 5: deletion propagation (baseline required by construction) ----

describe("reconcileAllMappings — deletions", () => {
  it("deleted in browser + raindrop untouched → deletes the raindrop and the link", async () => {
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 })]);
    api.getAllRaindropsInCollection.mockResolvedValue([raindrop({ _id: 7, link: "https://example.com/", title: "Example" })]);
    browserMock.bookmarks.getChildren.mockResolvedValue([]);
    browserMock.bookmarks.get.mockImplementation(async (id: string) => {
      if (id === "ff-bm-1") throw new Error("Bookmark not found");
      return [{ id, title: "x" }];
    });

    // A working create mock would EXPOSE resurrection: the raindrop deleted in
    // phase 1 is still in the (stale) phase-3 snapshot and must not come back.
    browserMock.bookmarks.create.mockResolvedValue({
      id: "ff-resurrected",
      title: "Example",
      url: "https://example.com/",
    });

    const result = await reconcileAllMappings();

    expect(api.deleteRaindrop).toHaveBeenCalledWith(7);
    expect(result.deletedInRaindrop).toBe(1);
    expect(store[STORAGE_KEYS.BOOKMARK_LINKS]).toEqual([]);
    expect(browserMock.bookmarks.create).not.toHaveBeenCalled();
    expect(result.errors).toEqual([]);
  });

  it("deleted in Raindrop + browser untouched → removes the browser bookmark and the link", async () => {
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 })]);
    api.getAllRaindropsInCollection.mockResolvedValue([]);
    browserMock.bookmarks.getChildren.mockResolvedValue([browserBookmark]);

    // Symmetric resurrection guard: the bookmark deleted in phase 1 is still
    // in the (stale) phase-2 browser snapshot and must not be pushed back.
    api.createRaindrops.mockResolvedValue([raindrop({ _id: 999, link: "https://example.com/", title: "Example" })]);

    const result = await reconcileAllMappings();

    expect(browserMock.bookmarks.remove).toHaveBeenCalledWith("ff-bm-1");
    expect(api.deleteRaindrop).not.toHaveBeenCalled();
    expect(result.deletedInBrowser).toBe(1);
    expect(store[STORAGE_KEYS.BOOKMARK_LINKS]).toEqual([]);
    expect(api.createRaindrops).not.toHaveBeenCalled();
    expect(result.errors).toEqual([]);
  });

  it("deleted in browser + EDITED in Raindrop → Raindrop wins → resurrects the bookmark", async () => {
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 })]);
    api.getAllRaindropsInCollection.mockResolvedValue([raindrop({ _id: 7, link: "https://example.com/", title: "Edited remotely" })]);
    browserMock.bookmarks.getChildren.mockResolvedValue([]);
    browserMock.bookmarks.get.mockImplementation(async (id: string) => {
      if (id === "ff-bm-1") throw new Error("Bookmark not found");
      return [{ id, title: "x" }];
    });
    browserMock.bookmarks.create.mockResolvedValue({
      id: "ff-bm-new",
      title: "Edited remotely",
      url: "https://example.com/",
    });

    const result = await reconcileAllMappings();

    expect(browserMock.bookmarks.create).toHaveBeenCalledWith({
      parentId: "ff-folder-1",
      title: "Edited remotely",
      url: "https://example.com/",
    });
    expect(api.deleteRaindrop).not.toHaveBeenCalled();
    expect(result.pulled).toBe(1);
    const links = store[STORAGE_KEYS.BOOKMARK_LINKS] as BookmarkLink[];
    expect(links).toHaveLength(1);
    expect(links[0].firefoxId).toBe("ff-bm-new");
    expect(links[0].raindropId).toBe(7);
  });
});

// ---- Step 7: no baseline → union/merge, never delete ----

describe("reconcileAllMappings — union without baseline", () => {
  it("unlinked items on both sides → creates on the opposite side, deletes nothing", async () => {
    store[STORAGE_KEYS.BOOKMARK_LINKS] = [];
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 })]);
    api.getAllRaindropsInCollection.mockResolvedValue([raindrop({ _id: 8, link: "https://only-raindrop.com/", title: "R-only" })]);
    browserMock.bookmarks.getChildren.mockResolvedValue([
      { id: "ff-bm-2", title: "B-only", url: "https://only-browser.com/", parentId: "ff-folder-1" },
    ]);
    api.createRaindrops.mockResolvedValue([raindrop({ _id: 100, link: "https://only-browser.com/", title: "B-only" })]);
    browserMock.bookmarks.create.mockResolvedValue({
      id: "ff-bm-3",
      title: "R-only",
      url: "https://only-raindrop.com/",
    });

    const result = await reconcileAllMappings();

    expect(api.createRaindrops).toHaveBeenCalledTimes(1);
    expect(browserMock.bookmarks.create).toHaveBeenCalledWith({
      parentId: "ff-folder-1",
      title: "R-only",
      url: "https://only-raindrop.com/",
    });
    expect(api.deleteRaindrop).not.toHaveBeenCalled();
    expect(browserMock.bookmarks.remove).not.toHaveBeenCalled();
    expect(result.createdInRaindrop).toBe(1);
    expect(result.createdInBrowser).toBe(1);
    const links = store[STORAGE_KEYS.BOOKMARK_LINKS] as BookmarkLink[];
    expect(links).toHaveLength(2);
  });

  it("same URL on both sides → adopts (links them, Raindrop wins content)", async () => {
    store[STORAGE_KEYS.BOOKMARK_LINKS] = [];
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 })]);
    api.getAllRaindropsInCollection.mockResolvedValue([raindrop({ _id: 9, link: "https://example.com/", title: "Raindrop title" })]);
    browserMock.bookmarks.getChildren.mockResolvedValue([
      { id: "ff-bm-4", title: "Browser title", url: "https://example.com/", parentId: "ff-folder-1" },
    ]);

    const result = await reconcileAllMappings();

    expect(result.adopted).toBe(1);
    expect(api.createRaindrops).not.toHaveBeenCalled();
    expect(browserMock.bookmarks.create).not.toHaveBeenCalled();
    expect(browserMock.bookmarks.update).toHaveBeenCalledWith("ff-bm-4", {
      title: "Raindrop title",
      url: "https://example.com/",
    });
    const links = store[STORAGE_KEYS.BOOKMARK_LINKS] as BookmarkLink[];
    expect(links).toHaveLength(1);
    expect(links[0].firefoxId).toBe("ff-bm-4");
    expect(links[0].raindropId).toBe(9);
  });
});

// ---- Steps 8-9: cross-mapping moves ----

const mapping2: FolderMapping = {
  id: "m2",
  firefoxFolderId: "ff-folder-2",
  raindropCollectionId: 43,
  folderName: "Play",
  raindropCollectionName: "Play",
  depth: 0,
  lastSync: 0,
};

describe("reconcileAllMappings — cross-mapping moves", () => {
  beforeEach(() => {
    store[STORAGE_KEYS.FOLDER_MAPPINGS] = [mapping, mapping2];
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 }), collection({ _id: 43 })]);
  });

  it("bookmark moved to another mapped folder → raindrop moves collection, same _id", async () => {
    api.getAllRaindropsInCollection.mockImplementation(async (id: number) =>
      id === 42 ? [raindrop({ _id: 7, link: "https://example.com/", title: "Example" })] : []
    );
    browserMock.bookmarks.getChildren.mockImplementation(async (id: string) =>
      id === "ff-folder-2" ? [{ ...browserBookmark, parentId: "ff-folder-2" }] : []
    );

    const result = await reconcileAllMappings();

    expect(api.updateRaindrop).toHaveBeenCalledWith(7, {
      link: "https://example.com/",
      title: "Example",
      collection: { $id: 43 },
    });
    expect(api.deleteRaindrop).not.toHaveBeenCalled();
    expect(api.createRaindrops).not.toHaveBeenCalled();
    expect(result.pushed).toBe(1);
    const links = store[STORAGE_KEYS.BOOKMARK_LINKS] as BookmarkLink[];
    expect(links[0].mappingId).toBe("m2");
    expect(links[0].raindropId).toBe(7);
  });

  it("raindrop moved to another mapped collection → browser bookmark moves folder, not deleted", async () => {
    api.getAllRaindropsInCollection.mockImplementation(async (id: number) =>
      id === 43 ? [raindrop({ _id: 7, link: "https://example.com/", title: "Example" })] : []
    );
    browserMock.bookmarks.getChildren.mockImplementation(async (id: string) => (id === "ff-folder-1" ? [browserBookmark] : []));

    const result = await reconcileAllMappings();

    expect(browserMock.bookmarks.move).toHaveBeenCalledWith("ff-bm-1", {
      parentId: "ff-folder-2",
    });
    expect(browserMock.bookmarks.remove).not.toHaveBeenCalled();
    expect(result.pulled).toBe(1);
    const links = store[STORAGE_KEYS.BOOKMARK_LINKS] as BookmarkLink[];
    expect(links[0].mappingId).toBe("m2");
  });

  it("both sides already in the target mapping → link re-pointed without API calls", async () => {
    // e.g. the previous pass moved the raindrop but the link update was lost
    // (SW died). Raindrop and bookmark agree; only the baseline is stale.
    api.getAllRaindropsInCollection.mockImplementation(async (id: number) =>
      id === 43 ? [raindrop({ _id: 7, link: "https://example.com/", title: "Example" })] : []
    );
    browserMock.bookmarks.getChildren.mockImplementation(async (id: string) =>
      id === "ff-folder-2" ? [{ ...browserBookmark, parentId: "ff-folder-2" }] : []
    );

    await reconcileAllMappings();

    expect(api.updateRaindrop).not.toHaveBeenCalled();
    expect(browserMock.bookmarks.move).not.toHaveBeenCalled();
    const links = store[STORAGE_KEYS.BOOKMARK_LINKS] as BookmarkLink[];
    expect(links[0].mappingId).toBe("m2");
    expect(links[0].raindropId).toBe(7);
  });
});

// ---- Step 10: deletion-safety guards (fail-closed) ----

describe("reconcileAllMappings — deletion-safety guards", () => {
  it("collection missing from cache (incomplete list) → mapping untouched", async () => {
    api.getAllCollections.mockResolvedValue([collection({ _id: 99 })]);
    api.getCollection.mockResolvedValue(collection({ _id: 42 })); // direct fetch: exists → cache incomplete
    browserMock.bookmarks.getChildren.mockResolvedValue([]);

    const result = await reconcileAllMappings();

    expect(api.deleteRaindrop).not.toHaveBeenCalled();
    expect(browserMock.bookmarks.remove).not.toHaveBeenCalled();
    expect(browserMock.bookmarks.removeTree).not.toHaveBeenCalled();
    expect(store[STORAGE_KEYS.BOOKMARK_LINKS] as BookmarkLink[]).toHaveLength(1);
    expect(result.deletedInRaindrop + result.deletedInBrowser).toBe(0);
  });

  it("raindrop fetch fails for a mapping → its links untouched", async () => {
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 })]);
    api.getAllRaindropsInCollection.mockRejectedValue(new Error("network"));
    browserMock.bookmarks.getChildren.mockResolvedValue([]);

    const result = await reconcileAllMappings();

    expect(api.deleteRaindrop).not.toHaveBeenCalled();
    expect(browserMock.bookmarks.remove).not.toHaveBeenCalled();
    expect(store[STORAGE_KEYS.BOOKMARK_LINKS] as BookmarkLink[]).toHaveLength(1);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it("persists a failed-mapping error with a type + message", async () => {
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 })]);
    api.getAllRaindropsInCollection.mockRejectedValue(new Error("network"));
    browserMock.bookmarks.getChildren.mockResolvedValue([]);

    await reconcileAllMappings();

    const stored = store[STORAGE_KEYS.SYNC_ERRORS] as { type: string; message: string }[] | undefined;
    expect(stored).toBeDefined();
    expect(stored!.some((e) => e.type === "fetch" && /network/.test(e.message))).toBe(true);
  });

  it("clears persisted errors on a clean pass (replace-all → [])", async () => {
    // Seed a stale error from a previous pass.
    store[STORAGE_KEYS.SYNC_ERRORS] = [{ type: "fetch", message: "old" }];
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 })]);
    api.getAllRaindropsInCollection.mockResolvedValue([raindrop({ _id: 7, link: "https://example.com/", title: "Example" })]);
    browserMock.bookmarks.getChildren.mockResolvedValue([browserBookmark]);

    const result = await reconcileAllMappings();

    expect(result.errors).toEqual([]);
    expect(store[STORAGE_KEYS.SYNC_ERRORS]).toEqual([]);
  });

  it("bookmark absent but existence check fails with a NON-not-found error → link kept (fail-closed)", async () => {
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 })]);
    api.getAllRaindropsInCollection.mockResolvedValue([raindrop({ _id: 7, link: "https://example.com/", title: "Example" })]);
    browserMock.bookmarks.getChildren.mockResolvedValue([]);
    browserMock.bookmarks.get.mockImplementation(async (id: string) => {
      // Contains "not found" but is NOT a bookmark-not-found → must fail closed.
      if (id === "ff-bm-1") throw new Error("Bookmarks database not found");
      return [{ id, title: "x" }];
    });

    const result = await reconcileAllMappings();

    expect(api.deleteRaindrop).not.toHaveBeenCalled();
    expect(store[STORAGE_KEYS.BOOKMARK_LINKS] as BookmarkLink[]).toHaveLength(1);
    expect(result.deletedInRaindrop).toBe(0);
  });

  it("unlinked raindrop whose URL is already linked elsewhere → no duplicate bookmark", async () => {
    store[STORAGE_KEYS.FOLDER_MAPPINGS] = [mapping, mapping2];
    store[STORAGE_KEYS.BOOKMARK_LINKS] = [
      {
        ...link,
        id: "l2",
        firefoxId: "ff-bm-9",
        raindropId: 20,
        mappingId: "m2",
        contentHash: syncedHash,
      },
    ];
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 }), collection({ _id: 43 })]);
    api.getAllRaindropsInCollection.mockImplementation(async (id: number) => {
      if (id === 42) {
        // duplicate raindrop: same URL as the l2 link, different _id, unlinked
        return [raindrop({ _id: 21, link: "https://example.com/", title: "Example" })];
      }
      return [raindrop({ _id: 20, link: "https://example.com/", title: "Example" })];
    });
    browserMock.bookmarks.getChildren.mockImplementation(async (id: string) =>
      id === "ff-folder-2" ? [{ ...browserBookmark, id: "ff-bm-9", parentId: "ff-folder-2" }] : []
    );

    const result = await reconcileAllMappings();

    expect(browserMock.bookmarks.create).not.toHaveBeenCalled();
    expect(result.createdInBrowser).toBe(0);
    expect(store[STORAGE_KEYS.BOOKMARK_LINKS] as BookmarkLink[]).toHaveLength(1);
  });
});

describe("reconcileAllMappings — links that cannot be read", () => {
  it("changes nothing and reports the error when the links cannot be read", async () => {
    // The bookmark was deleted in the browser: without its link the raindrop would look new.
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 })]);
    api.getAllRaindropsInCollection.mockResolvedValue([raindrop({ _id: 7, link: "https://example.com/", title: "Example" })]);
    browserMock.bookmarks.getChildren.mockResolvedValue([]);
    const read = browserMock.storage.local.get.getMockImplementation()!;
    browserMock.storage.local.get.mockImplementation(async (key: string) => {
      if (key === STORAGE_KEYS.BOOKMARK_LINKS) throw new Error("The storage could not be read");
      return read(key);
    });

    await expect(reconcileAllMappings()).rejects.toThrow("The storage could not be read");

    expect(browserMock.bookmarks.create).not.toHaveBeenCalled();
    expect(api.createRaindrops).not.toHaveBeenCalled();
    expect(api.deleteRaindrop).not.toHaveBeenCalled();
    expect(store[STORAGE_KEYS.BOOKMARK_LINKS]).toEqual([link]);
    expect(store[STORAGE_KEYS.SYNC_ERRORS]).toEqual([{ type: "connection", message: "Sync failed: Error: The storage could not be read" }]);
  });

  it.each([
    ["before the linked bookmarks are compared", 1],
    ["before the unlinked ones are matched", 2],
  ])("stops the pass when only the read %s fails", async (_case, failing) => {
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 })]);
    api.getAllRaindropsInCollection.mockResolvedValue([raindrop({ _id: 7, link: "https://example.com/", title: "Example" })]);
    browserMock.bookmarks.getChildren.mockResolvedValue([browserBookmark]);
    let reads = 0;
    const read = browserMock.storage.local.get.getMockImplementation()!;
    browserMock.storage.local.get.mockImplementation(async (key: string) => {
      if (key === STORAGE_KEYS.BOOKMARK_LINKS && ++reads === failing) throw new Error("The storage could not be read");
      return read(key);
    });

    await expect(reconcileAllMappings()).rejects.toThrow("The storage could not be read");

    expect(browserMock.bookmarks.create).not.toHaveBeenCalled();
    expect(browserMock.bookmarks.update).not.toHaveBeenCalled();
    expect(api.createRaindrops).not.toHaveBeenCalled();
    expect(api.updateRaindrop).not.toHaveBeenCalled();
    expect(store[STORAGE_KEYS.BOOKMARK_LINKS]).toEqual([link]);
  });

  it("creates no copy when the links cannot be read while a bookmark is adopted", async () => {
    store[STORAGE_KEYS.BOOKMARK_LINKS] = [];
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 })]);
    api.getAllRaindropsInCollection.mockResolvedValue([raindrop({ _id: 7, link: "https://example.com/", title: "Example" })]);
    browserMock.bookmarks.getChildren.mockResolvedValue([browserBookmark]);
    // The pass reads the links twice before it adopts the bookmark.
    let reads = 0;
    const read = browserMock.storage.local.get.getMockImplementation()!;
    browserMock.storage.local.get.mockImplementation(async (key: string) => {
      if (key === STORAGE_KEYS.BOOKMARK_LINKS && ++reads === 3) throw new Error("The storage could not be read");
      return read(key);
    });

    const result = await reconcileAllMappings();

    expect(result.errors).toEqual(['Failed to adopt "Example": Error: The storage could not be read']);
    expect(browserMock.bookmarks.create).not.toHaveBeenCalled();
    expect(api.createRaindrops).not.toHaveBeenCalled();
    expect(api.createRaindrop).not.toHaveBeenCalled();
  });
});

// ---- Step 11: idempotency + lock ----

describe("reconcileAllMappings — idempotency and lock", () => {
  it("second pass after a push performs zero writes (loop extinguishes)", async () => {
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 })]);
    api.getAllRaindropsInCollection.mockResolvedValue([raindrop({ _id: 7, link: "https://example.com/", title: "Example" })]);
    browserMock.bookmarks.getChildren.mockResolvedValue([{ ...browserBookmark, title: "Example v2" }]);

    const first = await reconcileAllMappings();
    expect(first.pushed).toBe(1);

    // Second pass sees the post-push Raindrop state; browser unchanged.
    api.getAllRaindropsInCollection.mockResolvedValue([raindrop({ _id: 7, link: "https://example.com/", title: "Example v2" })]);
    api.updateRaindrop.mockClear();
    browserMock.bookmarks.update.mockClear();
    browserMock.bookmarks.create.mockClear();

    const second = await reconcileAllMappings();

    expect(second.pushed + second.pulled).toBe(0);
    expect(api.updateRaindrop).not.toHaveBeenCalled();
    expect(browserMock.bookmarks.update).not.toHaveBeenCalled();
    expect(browserMock.bookmarks.create).not.toHaveBeenCalled();
  });

  it("marks the changes it makes as its own, so that they do not start another sync", async () => {
    store[STORAGE_KEYS.BOOKMARK_LINKS] = [];
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 })]);
    api.getAllRaindropsInCollection.mockResolvedValue([raindrop({ _id: 7, link: "https://example.com/", title: "Example" })]);
    const duringChange: boolean[] = [];
    browserMock.bookmarks.create.mockImplementation(async () => {
      duringChange.push(isSyncInProgress());
      return browserBookmark;
    });

    await reconcileAllMappings();

    expect(duringChange).toEqual([true]);
    expect(isSyncInProgress()).toBe(false);
  });

  it("fresh reconcile lock held → returns immediately without touching anything", async () => {
    store["reconcile_lock"] = { timestamp: Date.now() };

    const result = await reconcileAllMappings();

    expect(api.getAllCollections).not.toHaveBeenCalled();
    expect(result.pushed + result.pulled + result.deletedInRaindrop + result.deletedInBrowser).toBe(0);
  });
});

// ---- Step 1: no-op pass ----

describe("reconcileAllMappings — no-op", () => {
  it("does nothing when both sides match the baseline", async () => {
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 })]);
    api.getAllRaindropsInCollection.mockResolvedValue([raindrop({ _id: 7, link: "https://example.com/", title: "Example" })]);
    browserMock.bookmarks.getChildren.mockResolvedValue([browserBookmark]);

    const result = await reconcileAllMappings();

    expect(result.errors).toEqual([]);
    expect(
      result.pushed +
        result.pulled +
        result.deletedInRaindrop +
        result.deletedInBrowser +
        result.createdInRaindrop +
        result.createdInBrowser +
        result.adopted
    ).toBe(0);
    expect(api.updateRaindrop).not.toHaveBeenCalled();
    expect(api.deleteRaindrop).not.toHaveBeenCalled();
    expect(api.createRaindrops).not.toHaveBeenCalled();
    expect(browserMock.bookmarks.remove).not.toHaveBeenCalled();
    expect(browserMock.bookmarks.create).not.toHaveBeenCalled();
  });
});

// ---- Bookmarks without a title (icon-only on the bookmarks bar) ----
// Raindrop has no empty title: such an item is titled with its own link.
// That link-title must never be written back over an empty browser title.

describe("reconcileAllMappings — bookmarks without a title", () => {
  const url = "https://example.com/";
  const untitled = { ...browserBookmark, title: "" };

  function expectNoWrites(): void {
    expect(api.updateRaindrop).not.toHaveBeenCalled();
    expect(api.createRaindrops).not.toHaveBeenCalled();
    expect(api.deleteRaindrop).not.toHaveBeenCalled();
    expect(browserMock.bookmarks.update).not.toHaveBeenCalled();
    expect(browserMock.bookmarks.create).not.toHaveBeenCalled();
    expect(browserMock.bookmarks.remove).not.toHaveBeenCalled();
  }

  it("linked untitled bookmark + raindrop titled with its link → nothing is written", async () => {
    store[STORAGE_KEYS.BOOKMARK_LINKS] = [{ ...link, title: "", contentHash: computeBookmarkHash(url, "") }];
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 })]);
    api.getAllRaindropsInCollection.mockResolvedValue([raindrop({ _id: 7, link: url, title: url })]);
    browserMock.bookmarks.getChildren.mockResolvedValue([untitled]);

    const result = await reconcileAllMappings();

    expectNoWrites();
    expect(result.pushed + result.pulled).toBe(0);
  });

  it("new untitled bookmark → created in Raindrop titled with its link; next pass writes nothing", async () => {
    store[STORAGE_KEYS.BOOKMARK_LINKS] = [];
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 })]);
    api.getAllRaindropsInCollection.mockResolvedValue([]);
    browserMock.bookmarks.getChildren.mockResolvedValue([untitled]);
    api.createRaindrops.mockResolvedValue([raindrop({ _id: 100, link: url, title: url })]);

    const first = await reconcileAllMappings();

    expect(api.createRaindrops).toHaveBeenCalledWith([{ link: url, title: url, collection: { $id: 42 } }]);
    expect(first.createdInRaindrop).toBe(1);
    expect(browserMock.bookmarks.update).not.toHaveBeenCalled();

    api.getAllRaindropsInCollection.mockResolvedValue([raindrop({ _id: 100, link: url, title: url })]);
    api.createRaindrops.mockClear();

    const second = await reconcileAllMappings();

    expectNoWrites();
    expect(second.pushed + second.pulled).toBe(0);
  });

  it("title cleared in the browser → Raindrop gets the link as title; next pass writes nothing", async () => {
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 })]);
    api.getAllRaindropsInCollection.mockResolvedValue([raindrop({ _id: 7, link: url, title: "Example" })]);
    browserMock.bookmarks.getChildren.mockResolvedValue([untitled]);

    const first = await reconcileAllMappings();

    expect(api.updateRaindrop).toHaveBeenCalledWith(7, { link: url, title: url });
    expect(first.pushed).toBe(1);
    expect(browserMock.bookmarks.update).not.toHaveBeenCalled();

    api.getAllRaindropsInCollection.mockResolvedValue([raindrop({ _id: 7, link: url, title: url })]);
    api.updateRaindrop.mockClear();

    const second = await reconcileAllMappings();

    expectNoWrites();
    expect(second.pushed + second.pulled).toBe(0);
  });

  it("raindrop link changes while its title is still the link → browser URL follows, title stays empty", async () => {
    const newUrl = "https://example.com/new";
    store[STORAGE_KEYS.BOOKMARK_LINKS] = [{ ...link, title: "", contentHash: computeBookmarkHash(url, "") }];
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 })]);
    api.getAllRaindropsInCollection.mockResolvedValue([raindrop({ _id: 7, link: newUrl, title: newUrl })]);
    browserMock.bookmarks.getChildren.mockResolvedValue([untitled]);

    const result = await reconcileAllMappings();

    expect(browserMock.bookmarks.update).toHaveBeenCalledWith("ff-bm-1", {
      title: "",
      url: newUrl,
    });
    expect(result.pulled).toBe(1);
  });

  it("raindrop link changes but its title is still the OLD link → title stays empty; passes settle", async () => {
    const newUrl = "https://example.com/new";
    store[STORAGE_KEYS.BOOKMARK_LINKS] = [{ ...link, title: "", contentHash: computeBookmarkHash(url, "") }];
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 })]);
    api.getAllRaindropsInCollection.mockResolvedValue([raindrop({ _id: 7, link: newUrl, title: url })]);
    browserMock.bookmarks.getChildren.mockResolvedValue([untitled]);

    await reconcileAllMappings();

    expect(browserMock.bookmarks.update).toHaveBeenCalledWith("ff-bm-1", {
      title: "",
      url: newUrl,
    });

    // Browser now holds the new URL with no title; Raindrop still shows the old link as title.
    browserMock.bookmarks.getChildren.mockResolvedValue([{ ...untitled, url: newUrl }]);
    browserMock.bookmarks.update.mockClear();

    await reconcileAllMappings();

    expect(browserMock.bookmarks.update).not.toHaveBeenCalled();
    expect(api.updateRaindrop).toHaveBeenCalledWith(7, { link: newUrl, title: newUrl });

    api.getAllRaindropsInCollection.mockResolvedValue([raindrop({ _id: 7, link: newUrl, title: newUrl })]);
    api.updateRaindrop.mockClear();

    const third = await reconcileAllMappings();

    expectNoWrites();
    expect(third.pushed + third.pulled).toBe(0);
  });

  it("a real title set in Raindrop still reaches an untitled bookmark", async () => {
    store[STORAGE_KEYS.BOOKMARK_LINKS] = [{ ...link, title: "", contentHash: computeBookmarkHash(url, "") }];
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 })]);
    api.getAllRaindropsInCollection.mockResolvedValue([raindrop({ _id: 7, link: url, title: "Example" })]);
    browserMock.bookmarks.getChildren.mockResolvedValue([untitled]);

    await reconcileAllMappings();

    expect(browserMock.bookmarks.update).toHaveBeenCalledWith("ff-bm-1", {
      title: "Example",
      url,
    });
  });

  it("baseline saved by an older version (title = link on both sides) → refreshed without touching either side", async () => {
    // Older versions hashed the link-title literally.
    const legacyHash = hashString(`${normalizeUrl(url)}|${url}`);
    store[STORAGE_KEYS.BOOKMARK_LINKS] = [{ ...link, title: url, contentHash: legacyHash }];
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 })]);
    api.getAllRaindropsInCollection.mockResolvedValue([raindrop({ _id: 7, link: url, title: url })]);
    browserMock.bookmarks.getChildren.mockResolvedValue([{ ...browserBookmark, title: url }]);

    await reconcileAllMappings();
    expectNoWrites();

    const second = await reconcileAllMappings();
    expectNoWrites();
    expect(second.pushed + second.pulled).toBe(0);
  });

  it("raindrop-only item titled with its link → browser bookmark is created with that title (unchanged behaviour)", async () => {
    store[STORAGE_KEYS.BOOKMARK_LINKS] = [];
    api.getAllCollections.mockResolvedValue([collection({ _id: 42 })]);
    api.getAllRaindropsInCollection.mockResolvedValue([raindrop({ _id: 8, link: url, title: url })]);
    browserMock.bookmarks.getChildren.mockResolvedValue([]);
    browserMock.bookmarks.create.mockResolvedValue({ id: "ff-bm-9", title: url, url });

    await reconcileAllMappings();

    expect(browserMock.bookmarks.create).toHaveBeenCalledWith({
      parentId: "ff-folder-1",
      title: url,
      url,
    });
  });
});
