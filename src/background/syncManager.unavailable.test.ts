// Deletion safety when an item moved into a place that the pass could not read or map.
// Boundary mocks: webextension-polyfill + raindropApi.

import { describe, it, expect, vi, beforeEach } from "vitest";
import type { FolderMapping, BookmarkLink } from "../types/storage";
import type { Collection, Raindrop } from "../types/raindrop";
import { STORAGE_KEYS, DEFAULT_SYNC_SETTINGS } from "../types/storage";
import { computeBookmarkHash } from "../utils/hash";

const { store, browserMock, api } = vi.hoisted(() => {
  const store: Record<string, unknown> = {};
  const browserMock = {
    storage: {
      local: {
        get: vi.fn(),
        set: vi.fn(),
        remove: vi.fn(),
      },
    },
    bookmarks: {
      get: vi.fn(),
      getChildren: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      move: vi.fn(),
      remove: vi.fn(),
      removeTree: vi.fn(),
    },
  };
  const api = {
    getAllCollections: vi.fn(),
    getAllRaindropsInCollection: vi.fn(),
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

const URL = "https://example.com/";
const TITLE = "Example";

function mapping(id: string, firefoxFolderId: string, raindropCollectionId: number): FolderMapping {
  return {
    id,
    firefoxFolderId,
    raindropCollectionId,
    folderName: id,
    raindropCollectionName: id,
    depth: 0,
    lastSync: 0,
  };
}

// Synced baseline: the pair lives in mapping "source".
const link: BookmarkLink = {
  id: "l1",
  firefoxId: "bm-1",
  raindropId: 7,
  url: URL,
  title: TITLE,
  lastModified: 0,
  contentHash: computeBookmarkHash(URL, TITLE),
  syncStatus: "synced",
  mappingId: "source",
};

// Where each side of the pair currently is.
function pairLocation(browserFolderId: string, collectionId: number): void {
  browserMock.bookmarks.getChildren.mockImplementation(async (folderId: string) =>
    folderId === browserFolderId ? [{ id: "bm-1", title: TITLE, url: URL, parentId: folderId }] : []
  );
  api.getAllRaindropsInCollection.mockImplementation(async (id: number) =>
    id === collectionId ? [{ _id: 7, link: URL, title: TITLE, collection: { $id: id } } as unknown as Raindrop] : []
  );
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
  api.getAllCollections.mockResolvedValue([
    { _id: 42, title: "source", parent: null },
    { _id: 43, title: "target", parent: null },
  ] as unknown as Collection[]);

  for (const key of Object.keys(store)) delete store[key];
  store[STORAGE_KEYS.SYNC_SETTINGS] = { ...DEFAULT_SYNC_SETTINGS, enabled: true };
  store[STORAGE_KEYS.FOLDER_MAPPINGS] = [mapping("source", "folder-source", 42), mapping("target", "folder-target", 43)];
  store[STORAGE_KEYS.BOOKMARK_LINKS] = [link];
});

describe("raindrop moved into another mapped collection", () => {
  beforeEach(() => pairLocation("folder-source", 43));

  it("moves the bookmark when the target collection loads", async () => {
    const result = await reconcileAllMappings();

    expect(browserMock.bookmarks.move).toHaveBeenCalledWith("bm-1", { parentId: "folder-target" });
    expect(browserMock.bookmarks.remove).not.toHaveBeenCalled();
    expect(result.deletedInBrowser).toBe(0);
  });

  it("deletes nothing when it moved during the read and no collection returned it", async () => {
    api.getAllRaindropsInCollection.mockResolvedValue([]);
    api.getRaindrop.mockResolvedValue({ _id: 7, link: URL, title: TITLE, collection: { $id: 43 } } as unknown as Raindrop);

    const result = await reconcileAllMappings();

    expect(browserMock.bookmarks.remove).not.toHaveBeenCalled();
    expect(result.deletedInBrowser).toBe(0);
    expect(store[STORAGE_KEYS.BOOKMARK_LINKS]).toHaveLength(1);
  });

  it("deletes nothing when the target collection fails to load", async () => {
    const load = api.getAllRaindropsInCollection.getMockImplementation()!;
    api.getAllRaindropsInCollection.mockImplementation(async (id: number) => {
      if (id === 43) throw new Error("network error");
      return load(id);
    });

    const result = await reconcileAllMappings();

    expect(browserMock.bookmarks.remove).not.toHaveBeenCalled();
    expect(result.deletedInBrowser).toBe(0);
    expect(store[STORAGE_KEYS.BOOKMARK_LINKS]).toHaveLength(1);
  });

  it("deletes nothing when the target collection is missing from the collections list", async () => {
    api.getAllCollections.mockResolvedValue([{ _id: 42, title: "source", parent: null }] as unknown as Collection[]);
    api.getCollection.mockResolvedValue({ _id: 43, title: "target", parent: null } as unknown as Collection);

    const result = await reconcileAllMappings();

    expect(browserMock.bookmarks.remove).not.toHaveBeenCalled();
    expect(result.deletedInBrowser).toBe(0);
    expect(store[STORAGE_KEYS.BOOKMARK_LINKS]).toHaveLength(1);
  });

  it("moves the bookmark on the next pass, once the target collection loads", async () => {
    const load = api.getAllRaindropsInCollection.getMockImplementation()!;
    api.getAllRaindropsInCollection.mockImplementation(async (id: number) => {
      if (id === 43) throw new Error("network error");
      return load(id);
    });
    await reconcileAllMappings();
    api.getAllRaindropsInCollection.mockImplementation(load);

    const result = await reconcileAllMappings();

    expect(browserMock.bookmarks.move).toHaveBeenCalledWith("bm-1", { parentId: "folder-target" });
    expect(result.createdInBrowser + result.createdInRaindrop).toBe(0);
  });
});

describe("bookmark moved into another mapped folder", () => {
  beforeEach(() => pairLocation("folder-target", 42));

  it("moves the raindrop when the target folder is readable", async () => {
    const result = await reconcileAllMappings();

    expect(api.updateRaindrop).toHaveBeenCalledWith(7, { link: URL, title: TITLE, collection: { $id: 43 } });
    expect(api.deleteRaindrop).not.toHaveBeenCalled();
    expect(result.deletedInRaindrop).toBe(0);
  });

  it("deletes nothing when the target folder cannot be read", async () => {
    const read = browserMock.bookmarks.getChildren.getMockImplementation()!;
    browserMock.bookmarks.getChildren.mockImplementation(async (folderId: string) => {
      if (folderId === "folder-target") throw new Error("read error");
      return read(folderId);
    });

    const result = await reconcileAllMappings();

    expect(api.deleteRaindrop).not.toHaveBeenCalled();
    expect(result.deletedInRaindrop).toBe(0);
    expect(store[STORAGE_KEYS.BOOKMARK_LINKS]).toHaveLength(1);
  });

  it("moves the raindrop on the next pass, once the target folder is readable", async () => {
    const read = browserMock.bookmarks.getChildren.getMockImplementation()!;
    browserMock.bookmarks.getChildren.mockImplementation(async (folderId: string) => {
      if (folderId === "folder-target") throw new Error("read error");
      return read(folderId);
    });
    await reconcileAllMappings();
    browserMock.bookmarks.getChildren.mockImplementation(read);

    const result = await reconcileAllMappings();

    expect(api.updateRaindrop).toHaveBeenCalledWith(7, { link: URL, title: TITLE, collection: { $id: 43 } });
    expect(result.createdInBrowser + result.createdInRaindrop).toBe(0);
  });

  it("still deletes the raindrop of a deleted bookmark while another folder cannot be read", async () => {
    browserMock.bookmarks.getChildren.mockImplementation(async (folderId: string) => {
      if (folderId === "folder-target") throw new Error("read error");
      return [];
    });
    browserMock.bookmarks.get.mockImplementation(async (id: string) => {
      if (id === "bm-1") throw new Error("Bookmark not found");
      return [{ id, title: "x" }];
    });

    const result = await reconcileAllMappings();

    expect(api.deleteRaindrop).toHaveBeenCalledWith(7);
    expect(result.deletedInRaindrop).toBe(1);
  });
});

describe("item moved into a new place that could not be mapped", () => {
  it("deletes nothing when no collection could be created for the new subfolder", async () => {
    browserMock.bookmarks.getChildren.mockImplementation(async (folderId: string) => {
      if (folderId === "folder-source") return [{ id: "folder-new", title: "new", parentId: folderId }];
      return [];
    });
    api.getAllRaindropsInCollection.mockImplementation(async (id: number) =>
      id === 42 ? [{ _id: 7, link: URL, title: TITLE, collection: { $id: id } } as unknown as Raindrop] : []
    );
    api.createCollection.mockRejectedValue(new Error("network error"));

    const result = await reconcileAllMappings();

    expect(api.deleteRaindrop).not.toHaveBeenCalled();
    expect(result.deletedInRaindrop).toBe(0);
    expect(store[STORAGE_KEYS.BOOKMARK_LINKS]).toHaveLength(1);
  });

  it("deletes nothing when no folder could be created for the new child collection", async () => {
    pairLocation("folder-source", 44);
    api.getAllCollections.mockResolvedValue([
      { _id: 42, title: "source", parent: null },
      { _id: 43, title: "target", parent: null },
      { _id: 44, title: "new", parent: { $id: 43 } },
    ] as unknown as Collection[]);
    browserMock.bookmarks.create.mockRejectedValue(new Error("write error"));

    const result = await reconcileAllMappings();

    expect(browserMock.bookmarks.remove).not.toHaveBeenCalled();
    expect(result.deletedInBrowser).toBe(0);
    expect(store[STORAGE_KEYS.BOOKMARK_LINKS]).toHaveLength(1);
  });

  it("deletes nothing when the new subfolder is under a mapping whose collection is missing from the list", async () => {
    browserMock.bookmarks.getChildren.mockImplementation(async (folderId: string) => {
      if (folderId === "folder-target") return [{ id: "folder-new", title: "new", parentId: folderId }];
      return [];
    });
    api.getAllRaindropsInCollection.mockResolvedValue([
      { _id: 7, link: URL, title: TITLE, collection: { $id: 42 } } as unknown as Raindrop,
    ]);
    api.getAllCollections.mockResolvedValue([{ _id: 42, title: "source", parent: null }] as unknown as Collection[]);
    api.getCollection.mockResolvedValue({ _id: 43, title: "target", parent: null } as unknown as Collection);

    const result = await reconcileAllMappings();

    expect(api.deleteRaindrop).not.toHaveBeenCalled();
    expect(result.deletedInRaindrop).toBe(0);
    expect(store[STORAGE_KEYS.BOOKMARK_LINKS]).toHaveLength(1);
  });

  it("deletes nothing when the parent of the new subfolder could not be checked", async () => {
    store[STORAGE_KEYS.FOLDER_MAPPINGS] = [
      mapping("source", "folder-source", 42),
      { ...mapping("child", "folder-child", 43), parentMappingId: "source", depth: 1 },
    ];
    api.getAllCollections.mockResolvedValue([
      { _id: 42, title: "source", parent: null },
      { _id: 43, title: "child", parent: { $id: 42 } },
    ] as unknown as Collection[]);
    browserMock.bookmarks.getChildren.mockImplementation(async (folderId: string) =>
      folderId === "folder-child" ? [{ id: "folder-new", title: "new", parentId: folderId }] : []
    );
    api.getAllRaindropsInCollection.mockImplementation(async (id: number) =>
      id === 42 ? [{ _id: 7, link: URL, title: TITLE, collection: { $id: id } } as unknown as Raindrop] : []
    );
    let childReads = 0;
    browserMock.bookmarks.get.mockImplementation(async (id: string) => {
      // The first read is the check for deleted folders, the second is the tree walk.
      if (id === "folder-child" && ++childReads === 2) throw new Error("read error");
      return [{ id, title: "child" }];
    });

    const result = await reconcileAllMappings();

    expect(api.deleteRaindrop).not.toHaveBeenCalled();
    expect(result.deletedInRaindrop).toBe(0);
    expect(store[STORAGE_KEYS.BOOKMARK_LINKS]).toHaveLength(1);
  });
});

describe("mapped collection missing from the list", () => {
  const message = 'Collection "target" is missing from the Raindrop list. Its folder was not synced.';

  it("reports an error until the collection is listed again", async () => {
    pairLocation("folder-source", 42);
    const bothCollections = await api.getAllCollections();
    api.getAllCollections.mockResolvedValue([{ _id: 42, title: "source", parent: null }] as unknown as Collection[]);
    api.getCollection.mockRejectedValue(new Error("forbidden"));

    const result = await reconcileAllMappings();

    expect(result.errors).toEqual([message]);
    expect(store[STORAGE_KEYS.SYNC_ERRORS]).toEqual([{ type: "fetch", message }]);
    expect(store[STORAGE_KEYS.SYNC_STATS]).toMatchObject({ lastSyncStatus: "partial" });
    expect(browserMock.bookmarks.removeTree).not.toHaveBeenCalled();

    api.getAllCollections.mockResolvedValue(bothCollections);
    await reconcileAllMappings();

    expect(store[STORAGE_KEYS.SYNC_ERRORS]).toEqual([]);
    expect(store[STORAGE_KEYS.SYNC_STATS]).toMatchObject({ lastSyncStatus: "success" });
  });
});
