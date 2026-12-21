// A write that Raindrop may have carried out although its answer never arrived.
// Boundary mocks: webextension-polyfill + global fetch + time; the rest is real.

import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest";
import type { BookmarkLink, FolderMapping } from "../types/storage";
import { STORAGE_KEYS, DEFAULT_SYNC_SETTINGS } from "../types/storage";
import { computeBookmarkHash } from "../utils/hash";

const { store, browserMock } = vi.hoisted(() => ({
  store: {} as Record<string, unknown>,
  browserMock: {
    storage: { local: { get: vi.fn(), set: vi.fn(), remove: vi.fn(), clear: vi.fn() } },
    bookmarks: {
      get: vi.fn(),
      getChildren: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      move: vi.fn(),
      remove: vi.fn(),
      removeTree: vi.fn(),
    },
  },
}));

vi.mock("webextension-polyfill", () => ({ default: browserMock }));

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

const TRASH = -99;
const RECONCILE_LOCK = "reconcile_lock";
const URL_A = "https://example.com/a";
const URL_B = "https://example.com/b";

interface FakeBookmark {
  id: string;
  parentId: string;
  url: string;
  title: string;
}

interface FakeRaindrop {
  _id: number;
  link: string;
  title: string;
  collection: { $id: number };
}

type Loss = "headers time out" | "body times out" | "connection drops";
const LOSSES: Loss[] = ["headers time out", "body times out", "connection drops"];

let bookmarks: FakeBookmark[];
let raindrops: FakeRaindrop[];
let nextId: number;
let writes: string[]; // writes that reached Raindrop
let loss: { how: Loss; carriedOut: boolean; answered: number } | null; // applies to creates and updates after the answered ones
let refusal: number | null; // status of the answer to every create and update
let skippedUrl: string | null; // left out of a bulk creation, as Raindrop does with an item it does not accept
let unreadableCollection: number | null;
let unreadableFolder: string | null;
let collectionIds: number[];
let deletedFolder: string | null;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function carryOut(method: string, path: string, body: any): Response {
  if (method === "POST" && path === "/raindrops") {
    const accepted = body.items.filter((item: FakeRaindrop) => item.link !== skippedUrl);
    const items = accepted.map((item: Omit<FakeRaindrop, "_id">) => ({ ...item, _id: nextId++ }));
    raindrops.push(...items);
    return json({ result: true, items });
  }
  const id = Number(path.match(/^\/raindrop\/(\d+)$/)![1]);
  const item = raindrops.find((r) => r._id === id)!;
  Object.assign(item, body);
  return json({ result: true, item });
}

async function raindropServer(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace("/rest/v1", "");
  const { method } = request;
  if (method === "GET") {
    if (path === "/collections") {
      const items = collectionIds.map((_id) => ({ _id, title: `c${_id}`, parent: null }));
      return json({ result: true, items });
    }
    if (path === "/collections/childrens") return json({ result: true, items: [] });
    const collection = path.match(/^\/raindrops\/(\d+)$/);
    if (collection) {
      const id = Number(collection[1]);
      if (id === unreadableCollection) return json({ result: false }, 403);
      const start = Number(url.searchParams.get("page")) * 50;
      return json({ result: true, items: raindrops.filter((r) => r.collection.$id === id).slice(start, start + 50) });
    }
    const item = raindrops.find((r) => path === `/raindrop/${r._id}`);
    return item ? json({ result: true, item }) : json({ result: false }, 404);
  }
  writes.push(`${method} ${path}`);
  if (method === "DELETE" && path.startsWith("/collection/")) {
    const id = Number(path.split("/")[2]);
    collectionIds = collectionIds.filter((c) => c !== id);
    for (const r of raindrops) if (r.collection.$id === id) r.collection = { $id: TRASH };
    return json({ result: true });
  }
  if (method === "DELETE") {
    raindrops.find((r) => path === `/raindrop/${r._id}`)!.collection = { $id: TRASH };
    return json({ result: true });
  }
  if (refusal) return json({ result: false }, refusal);
  const body = await request.json();
  if (!loss || writes.length <= loss.answered) return carryOut(method, path, body);
  if (loss.carriedOut) carryOut(method, path, body);
  if (loss.how === "connection drops") throw new TypeError("Failed to fetch");
  if (loss.how === "body times out") return new Response(new ReadableStream(), { status: 200 });
  return new Promise<never>(() => {});
}

function mapping(id: string, raindropCollectionId: number): FolderMapping {
  return {
    id,
    firefoxFolderId: `folder-${id}`,
    raindropCollectionId,
    folderName: `c${raindropCollectionId}`,
    raindropCollectionName: `c${raindropCollectionId}`,
    depth: 0,
    lastSync: 0,
  };
}

function bookmark(): FakeBookmark {
  return bookmarks.find((b) => b.id === "bm-1")!;
}

/** Both sides, each item as [folder or collection, URL, title]. */
const inBrowser = () => bookmarks.map((b) => [b.parentId === "folder-m1" ? 42 : 43, b.url, b.title]);
const inRaindrop = () => raindrops.filter((r) => r.collection.$id !== TRASH).map((r) => [r.collection.$id, r.link, r.title]);

type Item = [number, string, string];

function expectBothSides(...items: Item[]): void {
  expect(inBrowser()).toEqual(items);
  expect(inRaindrop()).toEqual(items);
}

/** Both sides hold the items, every one is linked, and another pass writes nothing. */
async function expectSettled(...items: Item[]): Promise<void> {
  expectBothSides(...items);
  expect(store[STORAGE_KEYS.BOOKMARK_LINKS]).toHaveLength(items.length);
  writes = [];
  const { create, update, move, remove } = browserMock.bookmarks;
  for (const write of [create, update, move, remove]) write.mockClear();
  const result = await sync();
  expect(result.errors).toEqual([]);
  expect(writes).toEqual([]);
  for (const write of [create, update, move, remove]) expect(write).not.toHaveBeenCalled();
}

function linkedBookmark(): void {
  bookmarks = [{ id: "bm-1", parentId: "folder-m1", url: URL_A, title: "A" }];
  raindrops = [{ _id: 7, link: URL_A, title: "A", collection: { $id: 42 } }];
  const link: BookmarkLink = {
    id: "l1",
    firefoxId: "bm-1",
    raindropId: 7,
    url: URL_A,
    title: "A",
    lastModified: 0,
    contentHash: computeBookmarkHash(URL_A, "A"),
    syncStatus: "synced",
    mappingId: "m1",
  };
  store[STORAGE_KEYS.BOOKMARK_LINKS] = [link];
}

function newBookmark(): void {
  bookmarks = [{ id: "bm-1", parentId: "folder-m1", url: URL_A, title: "A" }];
}

async function finish<T>(work: Promise<T>): Promise<T> {
  work.catch(() => {});
  await vi.runAllTimersAsync();
  return work;
}

async function sync() {
  const { reconcileAllMappings } = await import("./syncManager");
  return finish(reconcileAllMappings());
}

async function syncWithoutAnswer(how: Loss = "headers time out", carriedOut = true, answered = 0) {
  writes = [];
  loss = { how, carriedOut, answered };
  const result = await sync();
  expect(result.errors).toHaveLength(1);
  loss = null;
}

/** Raindrop carries out the write, and the background stops before the answer. */
async function restartBeforeAnswer(): Promise<void> {
  loss = { how: "headers time out", carriedOut: true, answered: 0 };
  const { reconcileAllMappings } = await import("./syncManager");
  reconcileAllMappings().catch(() => {});
  await vi.advanceTimersByTimeAsync(1000);
  expect(writes).toHaveLength(1);
  vi.clearAllTimers();
  vi.resetModules();
  await vi.advanceTimersByTimeAsync(5 * 60 * 1000); // the lock of the stopped pass expires
  loss = null;
}

function failSaving(storageKey: string): void {
  const save = browserMock.storage.local.set.getMockImplementation()!;
  browserMock.storage.local.set.mockImplementation(async (items: Record<string, unknown>) => {
    if (storageKey in items) throw new Error("Storage is full");
    return save(items);
  });
}

function failReading(storageKey: string, isFailing: () => boolean = () => true): void {
  const read = browserMock.storage.local.get.getMockImplementation()!;
  browserMock.storage.local.get.mockImplementation(async (keys: string | string[]) => {
    if (keys === storageKey && isFailing()) throw new Error("The storage could not be read");
    return read(keys);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  vi.resetModules();
  for (const key of Object.keys(store)) delete store[key];
  store[STORAGE_KEYS.API_TOKEN] = { testToken: "test-token" };
  store[STORAGE_KEYS.SYNC_SETTINGS] = { ...DEFAULT_SYNC_SETTINGS, enabled: true };
  store[STORAGE_KEYS.FOLDER_MAPPINGS] = [mapping("m1", 42), mapping("m2", 43)];
  bookmarks = [];
  raindrops = [];
  nextId = 100;
  writes = [];
  loss = null;
  refusal = null;
  skippedUrl = null;
  unreadableCollection = null;
  unreadableFolder = null;
  collectionIds = [42, 43];
  deletedFolder = null;

  fetchMock.mockImplementation(raindropServer);
  const { local } = browserMock.storage;
  local.get.mockImplementation(async (keys: string | string[]) =>
    structuredClone(Object.fromEntries([keys].flat().flatMap((key) => (key in store ? [[key, store[key]]] : []))))
  );
  local.set.mockImplementation(async (items: Record<string, unknown>) => {
    Object.assign(store, structuredClone(items));
  });
  local.remove.mockImplementation(async (key: string) => {
    delete store[key];
  });
  local.clear.mockImplementation(async () => {
    for (const key of Object.keys(store)) delete store[key];
  });

  const api = browserMock.bookmarks;
  api.get.mockImplementation(async (id: string) => {
    if (id === deletedFolder) throw new Error("Bookmark not found");
    if (id.startsWith("folder-")) return [{ id, title: id }];
    const found = bookmarks.find((b) => b.id === id);
    if (!found) throw new Error("Bookmark not found");
    return [{ ...found }];
  });
  api.getChildren.mockImplementation(async (parentId: string) => {
    if (parentId === unreadableFolder) throw new Error("The folder could not be read");
    return bookmarks.filter((b) => b.parentId === parentId).map((b) => ({ ...b }));
  });
  api.create.mockImplementation(async (data: Omit<FakeBookmark, "id">) => {
    const created = { ...data, id: `bm-${nextId++}` };
    bookmarks.push(created);
    return { ...created };
  });
  api.update.mockImplementation(async (id: string, changes: Partial<FakeBookmark>) => {
    Object.assign(
      bookmarks.find((b) => b.id === id)!,
      changes
    );
  });
  api.move.mockImplementation(async (id: string, { parentId }: { parentId: string }) => {
    bookmarks.find((b) => b.id === id)!.parentId = parentId;
  });
  api.remove.mockImplementation(async (id: string) => {
    bookmarks = bookmarks.filter((b) => b.id !== id);
  });
});

afterEach(() => vi.useRealTimers());

describe.each(LOSSES)("update carried out, %s", (how) => {
  beforeEach(async () => {
    linkedBookmark();
    bookmark().title = "B";
    await syncWithoutAnswer(how);
    expect(inRaindrop()).toEqual([[42, URL_A, "B"]]);
  });

  it("keeps the next title", async () => {
    bookmark().title = "C";
    await sync();
    expectBothSides([42, URL_A, "C"]);
  });

  it("keeps the next URL", async () => {
    bookmark().url = URL_B;
    await sync();
    expectBothSides([42, URL_B, "B"]);
  });

  it("deletes the raindrop when the bookmark was deleted", async () => {
    bookmarks = [];
    await sync();
    expectBothSides();
  });

  it("keeps the next move to another folder", async () => {
    bookmark().parentId = "folder-m2";
    await sync();
    expectBothSides([43, URL_A, "B"]);
  });

  it("restores the link without a new change and then writes nothing", async () => {
    await sync();
    await expectSettled([42, URL_A, "B"]);
  });
});

describe.each(LOSSES)("move carried out, %s", (how) => {
  beforeEach(async () => {
    linkedBookmark();
    bookmark().parentId = "folder-m2";
    await syncWithoutAnswer(how);
    expect(inRaindrop()).toEqual([[43, URL_A, "A"]]);
  });

  it("keeps the next title", async () => {
    bookmark().title = "C";
    await sync();
    expectBothSides([43, URL_A, "C"]);
  });

  it("keeps the move back", async () => {
    bookmark().parentId = "folder-m1";
    await sync();
    expectBothSides([42, URL_A, "A"]);
  });

  it("deletes the raindrop when the bookmark was deleted", async () => {
    bookmarks = [];
    await sync();
    expectBothSides();
  });

  it("restores the link without a new change and then writes nothing", async () => {
    await sync();
    await expectSettled([43, URL_A, "A"]);
  });
});

describe("update without an answer", () => {
  beforeEach(() => {
    linkedBookmark();
    bookmark().title = "B";
  });

  it("is sent again when it did not reach Raindrop", async () => {
    await syncWithoutAnswer("headers time out", false);
    expect(inRaindrop()).toEqual([[42, URL_A, "A"]]);
    await sync();
    await expectSettled([42, URL_A, "B"]);
  });

  it("is forgotten once Raindrop turns out not to have it", async () => {
    await syncWithoutAnswer("headers time out", false);
    bookmark().title = "A";
    await sync();
    raindrops[0].title = "B"; // edited in Raindrop, not by the lost write
    await sync();
    expectBothSides([42, URL_A, "B"]);
  });

  it("yields to a third version in Raindrop", async () => {
    await syncWithoutAnswer();
    raindrops[0].title = "other";
    bookmark().title = "C";
    await sync();
    await expectSettled([42, URL_A, "other"]);
  });

  it("restores a deleted bookmark when Raindrop has a third version", async () => {
    await syncWithoutAnswer();
    raindrops[0].title = "other";
    bookmarks = [];
    await sync();
    await expectSettled([42, URL_A, "other"]);
  });

  it("loses no edit when several answers in a row are lost", async () => {
    await syncWithoutAnswer();
    bookmark().title = "C";
    await syncWithoutAnswer();
    bookmark().title = "D";
    await sync();
    await expectSettled([42, URL_A, "D"]);
  });

  it("survives a background restart before the answer", async () => {
    await restartBeforeAnswer();
    bookmark().title = "C";
    await sync();
    await expectSettled([42, URL_A, "C"]);
  });

  it.each([
    ["edited", () => (bookmark().title = "C"), [[42, URL_A, "C"]]],
    ["deleted", () => (bookmarks = []), []],
  ])("waits for a readable collection when the bookmark was %s", async (_case, change, expected) => {
    await syncWithoutAnswer();
    change();
    unreadableCollection = 42;
    writes = [];
    await sync();
    expect(writes).toEqual([]);
    unreadableCollection = null;
    await sync();
    expectBothSides(...(expected as Item[]));
  });

  it("is not sent when the links cannot be read to save the sent version", async () => {
    let reads = 0;
    // The first read starts the pass over the links, the second one is part of saving.
    failReading(STORAGE_KEYS.BOOKMARK_LINKS, () => ++reads === 2);
    const result = await sync();
    expect(result.errors).toHaveLength(1);
    expect(writes).toEqual([]);
  });

  it("is not sent when the sent version cannot be saved", async () => {
    failSaving(STORAGE_KEYS.BOOKMARK_LINKS);
    const result = await sync();
    expect(result.errors).toHaveLength(1);
    expect(writes).toEqual([]);
  });
});

// A dropped connection makes the client repeat the request and leaves several equal raindrops, so it is not listed here.
describe.each(["headers time out", "body times out"] as Loss[])("creation carried out, %s", (how) => {
  beforeEach(async () => {
    newBookmark();
    await syncWithoutAnswer(how);
    expect(inRaindrop()).toEqual([[42, URL_A, "A"]]);
  });

  it("keeps the next title", async () => {
    bookmark().title = "C";
    await sync();
    await expectSettled([42, URL_A, "C"]);
  });

  it("keeps the next URL and makes no second bookmark", async () => {
    bookmark().url = URL_B;
    await sync();
    await expectSettled([42, URL_B, "A"]);
  });

  it("keeps the move to another folder", async () => {
    bookmark().parentId = "folder-m2";
    await sync();
    await expectSettled([43, URL_A, "A"]);
  });

  it("deletes the raindrop when the bookmark was deleted", async () => {
    bookmarks = [];
    await sync();
    await expectSettled();
    expect(raindrops[0].collection.$id).toBe(TRASH);
  });

  it("links the bookmark without a new change and then writes nothing", async () => {
    await sync();
    await expectSettled([42, URL_A, "A"]);
  });
});

describe("creation without an answer", () => {
  beforeEach(newBookmark);

  it("is repeated when it did not reach Raindrop", async () => {
    await syncWithoutAnswer("headers time out", false);
    bookmark().title = "C";
    await sync();
    await expectSettled([42, URL_A, "C"]);
  });

  it("is forgotten when it did not reach Raindrop and the bookmark was deleted", async () => {
    await syncWithoutAnswer("headers time out", false);
    bookmarks = [];
    await sync();
    raindrops = [{ _id: 8, link: URL_A, title: "A", collection: { $id: 42 } }]; // added in Raindrop later
    await sync();
    expectBothSides([42, URL_A, "A"]);
  });

  it("yields to a third version in Raindrop", async () => {
    await syncWithoutAnswer();
    raindrops[0].title = "other";
    bookmark().title = "C";
    await sync();
    await expectSettled([42, URL_A, "other"]);
  });

  it("survives a background restart before the answer", async () => {
    await restartBeforeAnswer();
    bookmark().url = URL_B;
    await sync();
    await expectSettled([42, URL_B, "A"]);
  });

  it.each([
    ["edited", () => (bookmark().title = "C"), [[42, URL_A, "C"]]],
    ["deleted", () => (bookmarks = []), []],
    ["moved to a folder that can be read", () => (bookmark().parentId = "folder-m2"), [[43, URL_A, "A"]]],
  ])("waits for a readable collection when the bookmark was %s", async (_case, change, expected) => {
    await syncWithoutAnswer();
    change();
    unreadableCollection = 42;
    writes = [];
    await sync();
    expect(writes).toEqual([]);
    unreadableCollection = null;
    await sync();
    await expectSettled(...(expected as Item[]));
  });

  it("keeps two bookmarks with the same URL apart", async () => {
    bookmarks.push({ id: "bm-2", parentId: "folder-m1", url: URL_A, title: "second" });
    await syncWithoutAnswer();
    raindrops.reverse();
    bookmark().title = "C";
    await sync();
    expect(inBrowser()).toEqual([
      [42, URL_A, "C"],
      [42, URL_A, "second"],
    ]);
    expect(inRaindrop()).toEqual([
      [42, URL_A, "second"],
      [42, URL_A, "C"],
    ]);
  });

  it("is not sent when the sent version cannot be saved", async () => {
    failSaving(STORAGE_KEYS.SENT_CREATIONS);
    const result = await sync();
    expect(result.errors).toHaveLength(1);
    expect(writes).toEqual([]);
  });
});

describe("a forgotten sent version changes nothing", () => {
  async function remap(id: string, collectionId: number): Promise<void> {
    const { removeFolderMapping, addFolderMapping } = await import("./storage");
    await removeFolderMapping(id);
    await addFolderMapping(mapping(id, collectionId));
  }

  async function disconnect(): Promise<void> {
    const { resetLocalState } = await import("./storage");
    const saved = structuredClone(store);
    await resetLocalState();
    for (const key of [STORAGE_KEYS.API_TOKEN, STORAGE_KEYS.SYNC_SETTINGS, STORAGE_KEYS.FOLDER_MAPPINGS]) store[key] = saved[key];
    await sync();
  }

  async function fullResync(): Promise<void> {
    const { performFullResync } = await import("./syncManager");
    await finish(performFullResync());
  }

  const FORGET: [string, () => Promise<unknown>][] = [
    ["the mapping was removed and added again", () => remap("m1", 42).then(sync)],
    ["Disconnect", disconnect],
    ["Full Resync", fullResync],
  ];

  it.each(FORGET)("after an update and %s", async (_case, forget) => {
    linkedBookmark();
    bookmark().title = "B";
    await syncWithoutAnswer();
    bookmark().title = "C";
    await forget();
    await expectSettled([42, URL_A, "B"]);
  });

  it.each(FORGET)("after a creation and %s", async (_case, forget) => {
    newBookmark();
    await syncWithoutAnswer();
    bookmarks = [];
    await forget();
    await expectSettled([42, URL_A, "A"]);
  });

  it.each(FORGET)("after a creation that left equal raindrops, an edit and %s", async (_case, forget) => {
    newBookmark();
    loss = { how: "connection drops", carriedOut: true, answered: 0 };
    await sync();
    loss = null;
    await sync();
    expect(raindrops.length).toBeGreaterThan(1);
    bookmark().title = "C";
    await sync();
    await forget();
    expect(inBrowser()).toEqual([[42, URL_A, "C"]]);
  });

  it("after a move and the removal of the mapping it was moved to", async () => {
    linkedBookmark();
    bookmark().parentId = "folder-m2";
    await syncWithoutAnswer();
    bookmark().title = "C";
    await remap("m2", 43);
    await sync();
    await expectSettled([43, URL_A, "A"]);
  });
});

describe("move without an answer", () => {
  beforeEach(() => {
    linkedBookmark();
    bookmark().parentId = "folder-m2";
  });

  it("keeps the next URL", async () => {
    await syncWithoutAnswer();
    bookmark().url = URL_B;
    await sync();
    await expectSettled([43, URL_B, "A"]);
  });

  it("is sent again when it did not reach Raindrop", async () => {
    await syncWithoutAnswer("headers time out", false);
    await sync();
    await expectSettled([43, URL_A, "A"]);
  });

  it("yields to a third version in Raindrop", async () => {
    await syncWithoutAnswer();
    raindrops[0].title = "other";
    bookmark().title = "C";
    await sync();
    await expectSettled([43, URL_A, "other"]);
  });

  it("survives a background restart before the answer", async () => {
    await restartBeforeAnswer();
    bookmark().title = "C";
    await sync();
    await expectSettled([43, URL_A, "C"]);
  });

  it.each([42, 43])("waits while collection %i cannot be read", async (collectionId) => {
    await syncWithoutAnswer();
    bookmarks = [];
    unreadableCollection = collectionId;
    writes = [];
    await sync();
    expect(writes).toEqual([]);
    unreadableCollection = null;
    await sync();
    await expectSettled();
  });

  it.each([
    ["edited", () => (bookmark().title = "C"), [[43, URL_A, "C"]]],
    ["given a new URL", () => (bookmark().url = URL_B), [[43, URL_B, "A"]]],
    ["deleted", () => (bookmarks = []), []],
  ])("keeps the change when the old folder was deleted and the bookmark was %s", async (_case, change, expected) => {
    await syncWithoutAnswer();
    change();
    deletedFolder = "folder-m1";
    await sync();
    await expectSettled(...(expected as Item[]));
  });

  it("is created again when it did not arrive and the old folder was deleted", async () => {
    await syncWithoutAnswer("headers time out", false);
    deletedFolder = "folder-m1";
    await sync();
    await expectSettled([43, URL_A, "A"]);
  });
});

describe("a creation settled while the links cannot be read", () => {
  it("keeps the other links when linking the bookmark cannot read them", async () => {
    linkedBookmark();
    bookmarks.push({ id: "bm-2", parentId: "folder-m1", url: URL_B, title: "N" });
    await syncWithoutAnswer();
    bookmark().title = "C";
    // The first read looks for the links, the second one is part of linking the bookmark.
    let reads = 0;
    failReading(STORAGE_KEYS.BOOKMARK_LINKS, () => ++reads === 2);
    await sync();
    await sync();
    await expectSettled([42, URL_A, "C"], [42, URL_B, "N"]);
  });

  it("gives its raindrop to no other bookmark with the same URL", async () => {
    newBookmark();
    await syncWithoutAnswer();
    bookmarks.push({ id: "bm-2", parentId: "folder-m1", url: URL_A, title: "Copy" });
    let reads = 0;
    failReading(STORAGE_KEYS.BOOKMARK_LINKS, () => ++reads === 1);
    await sync();
    await sync();
    await expectSettled([42, URL_A, "A"], [42, URL_A, "Copy"]);
  });

  it("keeps the next title when a linked bookmark has the same URL", async () => {
    linkedBookmark();
    bookmarks.push({ id: "bm-2", parentId: "folder-m1", url: URL_A, title: "A" });
    await syncWithoutAnswer();
    bookmarks[1].title = "C";
    raindrops.reverse();
    let reads = 0;
    failReading(STORAGE_KEYS.BOOKMARK_LINKS, () => ++reads === 1);
    await sync();
    raindrops.reverse();
    await sync();
    await expectSettled([42, URL_A, "A"], [42, URL_A, "C"]);
  });
});

describe("a link that could not be saved", () => {
  // Reads of the links in a pass without sent creations: the linked bookmarks,
  // the unlinked ones, then the one inside linking the pair.
  const failLinking = () => {
    let reads = 0;
    failReading(STORAGE_KEYS.BOOKMARK_LINKS, () => ++reads === 3);
  };
  const restoreReading = () =>
    browserMock.storage.local.get.mockImplementation(async (keys: string | string[]) =>
      structuredClone(Object.fromEntries([keys].flat().flatMap((key) => (key in store ? [[key, store[key]]] : []))))
    );

  it("gives its raindrop to no waiting creation with the same URL", async () => {
    bookmarks = [
      { id: "bm-1", parentId: "folder-m1", url: URL_A, title: "A" },
      { id: "bm-2", parentId: "folder-m1", url: URL_A, title: "B" },
    ];
    raindrops = [{ _id: 7, link: URL_A, title: "A", collection: { $id: 42 } }];
    const sent = (title: string) => ({ url: URL_A, title, contentHash: computeBookmarkHash(URL_A, title), mappingId: "m1" });
    store[STORAGE_KEYS.SENT_CREATIONS] = [
      { ...sent("B"), firefoxId: "bm-2" },
      { ...sent("A"), firefoxId: "bm-1", raindropId: 7 },
    ];
    await sync();
    await expectSettled([42, URL_A, "A"], [42, URL_A, "B"]);
  });

  it("keeps no pair of a removed mapping", async () => {
    bookmarks = [{ id: "bm-1", parentId: "folder-m1", url: URL_A, title: "A" }];
    raindrops = [{ _id: 7, link: URL_A, title: "A", collection: { $id: 42 } }];
    store[STORAGE_KEYS.SENT_CREATIONS] = [
      { url: URL_A, title: "A", contentHash: computeBookmarkHash(URL_A, "A"), mappingId: "m-removed", firefoxId: "bm-1", raindropId: 7 },
    ];
    await sync();
    bookmarks[0].title = "C";
    await sync();
    await expectSettled([42, URL_A, "C"]);
  });

  it("keeps nothing when Disconnect clears the storage while the link is saved", async () => {
    bookmarks = [{ id: "bm-1", parentId: "folder-m1", url: URL_A, title: "B" }];
    raindrops = [{ _id: 7, link: URL_A, title: "A", collection: { $id: 42 } }];
    let reads = 0;
    failReading(STORAGE_KEYS.BOOKMARK_LINKS, () => {
      if (++reads !== 3) return false;
      for (const key of Object.keys(store)) delete store[key];
      return true;
    });
    await expect(sync()).rejects.toThrow("stopped");
    expect(store).toEqual({});
  });

  describe.each([
    [
      "adopted",
      () => {
        bookmarks = [{ id: "bm-1", parentId: "folder-m1", url: URL_A, title: "B" }];
        raindrops = [{ _id: 7, link: URL_A, title: "A", collection: { $id: 42 } }];
      },
    ],
    ["created from a raindrop", () => (raindrops = [{ _id: 7, link: URL_A, title: "A", collection: { $id: 42 } }])],
  ])("for a bookmark %s", (_case, setUp) => {
    beforeEach(async () => {
      setUp();
      failLinking();
      const result = await sync();
      expect(result.errors).toHaveLength(1);
      restoreReading();
      expect(inBrowser()).toEqual([[42, URL_A, "A"]]);
    });

    it("keeps the next title", async () => {
      bookmarks[0].title = "C";
      await sync();
      await expectSettled([42, URL_A, "C"]);
    });

    it("deletes the raindrop when the bookmark was deleted", async () => {
      bookmarks = [];
      await sync();
      await expectSettled();
    });

    it("deletes the bookmark when the raindrop was deleted", async () => {
      raindrops[0].collection = { $id: TRASH };
      await sync();
      await expectSettled();
    });

    it("keeps the next title in Raindrop", async () => {
      raindrops[0].title = "D";
      await sync();
      await expectSettled([42, URL_A, "D"]);
    });

    it("gets no copy of a raindrop moved to another folder while its own folder cannot be read", async () => {
      raindrops[0].collection = { $id: 43 };
      raindrops[0].link = URL_B;
      unreadableFolder = "folder-m1";
      await sync();
      unreadableFolder = null;
      await sync();
      await expectSettled([43, URL_B, "A"]);
    });

    it("gets no copy of a raindrop with a new URL while the links still cannot be read", async () => {
      raindrops[0].link = URL_B;
      let reads = 0;
      failReading(STORAGE_KEYS.BOOKMARK_LINKS, () => ++reads === 1);
      await sync();
      restoreReading();
      await sync();
      await expectSettled([42, URL_B, "A"]);
    });
  });
});

describe("several creations without an answer", () => {
  it("gives a raindrop changed in Raindrop to no other bookmark with the same URL", async () => {
    newBookmark();
    bookmarks.push({ id: "bm-2", parentId: "folder-m1", url: URL_A, title: "second" });
    await syncWithoutAnswer();
    raindrops[0].title = "other";
    raindrops.reverse();
    bookmarks[1].title = "C";
    await sync();
    expect(inBrowser()).toEqual([
      [42, URL_A, "other"],
      [42, URL_A, "C"],
    ]);
    expect(inRaindrop()).toEqual([
      [42, URL_A, "C"],
      [42, URL_A, "other"],
    ]);
  });

  it.each([true, false])("settles the part of a long list that got no answer (carried out: %s)", async (carriedOut) => {
    bookmarks = Array.from({ length: 150 }, (_, i) => ({
      id: `bm-${i}`,
      parentId: "folder-m1",
      url: `https://example.com/${i}`,
      title: `Item ${i}`,
    }));
    await syncWithoutAnswer("headers time out", carriedOut, 1);
    expect(inRaindrop()).toHaveLength(carriedOut ? 150 : 100);
    bookmarks[0].title = "first part";
    bookmarks[149].title = "second part";
    bookmarks.splice(120, 1);
    await sync();
    expect(inRaindrop()).toHaveLength(149);
    await expectSettled(...(inBrowser() as Item[]));
  });

  it.each([
    ["edited", () => (bookmark().title = "C"), [[42, URL_A, "C"]]],
    ["deleted", () => (bookmarks = []), []],
  ])("waits for a readable browser folder when the bookmark was %s", async (_case, change, expected) => {
    newBookmark();
    await syncWithoutAnswer();
    change();
    unreadableFolder = "folder-m1";
    writes = [];
    await sync();
    expect(writes).toEqual([]);
    unreadableFolder = null;
    await sync();
    await expectSettled(...(expected as Item[]));
  });

  it("does not stop the rest of the pass when the link cannot be saved", async () => {
    newBookmark();
    await syncWithoutAnswer();
    bookmark().title = "C";
    raindrops.push({ _id: 9, link: URL_B, title: "from Raindrop", collection: { $id: 43 } });
    const { set } = browserMock.storage.local;
    const save = set.getMockImplementation()!;
    let failed = false;
    set.mockImplementation(async (items: Record<string, unknown>) => {
      if (STORAGE_KEYS.BOOKMARK_LINKS in items && !failed) {
        failed = true;
        throw new Error("Storage is full");
      }
      return save(items);
    });
    writes = [];
    const result = await sync();
    expect(result.errors).toHaveLength(1);
    expect(writes).toEqual([]);
    expect(inBrowser()).toContainEqual([43, URL_B, "from Raindrop"]);
    await sync();
    await expectSettled([42, URL_A, "C"], [43, URL_B, "from Raindrop"]);
  });
});

describe("a write that Raindrop did not carry out for certain", () => {
  /** The same version appears in Raindrop later, but not from the write that failed. */
  async function syncRefused(status: number): Promise<void> {
    refusal = status;
    const result = await sync();
    expect(result.errors).toHaveLength(1);
    refusal = null;
    store[STORAGE_KEYS.API_TOKEN] = { testToken: "test-token" }; // a 401 clears it
  }

  function addFromElsewhere(title: string): void {
    raindrops.push({ _id: 900, link: URL_A, title, collection: { $id: 42 } });
  }

  it.each([400, 401, 403, 404, 429])("forgets an update refused with %i", async (status) => {
    linkedBookmark();
    bookmark().title = "B";
    await syncRefused(status);
    bookmark().title = "C";
    raindrops[0].title = "B";
    await sync();
    await expectSettled([42, URL_A, "B"]);
  });

  it.each([400, 401, 403, 404, 429])("forgets a creation refused with %i", async (status) => {
    newBookmark();
    await syncRefused(status);
    bookmarks = [];
    addFromElsewhere("A");
    await sync();
    await expectSettled([42, URL_A, "A"]);
  });

  it("keeps the move and the new title of a bookmark whose creation was refused", async () => {
    newBookmark();
    await syncRefused(400);
    bookmark().parentId = "folder-m2";
    bookmark().title = "mine";
    addFromElsewhere("other");
    await sync();
    expect(inBrowser()).toContainEqual([43, URL_A, "mine"]);
    expect(inRaindrop()).toContainEqual([43, URL_A, "mine"]);
    expect(inRaindrop()).toContainEqual([42, URL_A, "other"]);
  });

  it("forgets a bookmark that Raindrop left out of its answer", async () => {
    newBookmark();
    skippedUrl = URL_A;
    await sync();
    skippedUrl = null;
    bookmarks = [];
    addFromElsewhere("A");
    await sync();
    await expectSettled([42, URL_A, "A"]);
  });

  it("forgets an update that was not sent because the token was gone", async () => {
    linkedBookmark();
    bookmark().title = "B";
    fetchMock.mockImplementation(async (request: Request) => {
      if (request.url.includes("/raindrops/43")) delete store[STORAGE_KEYS.API_TOKEN];
      return raindropServer(request);
    });
    expect((await sync()).errors).toHaveLength(1);
    expect(writes).toEqual([]);
    fetchMock.mockImplementation(raindropServer);
    store[STORAGE_KEYS.API_TOKEN] = { testToken: "test-token" };
    bookmark().title = "C";
    raindrops[0].title = "B";
    await sync();
    await expectSettled([42, URL_A, "B"]);
  });

  it.each([
    ["update", linkedBookmark],
    ["creation", newBookmark],
  ])("remembers a refused %s when an earlier attempt got no answer", async (_case, arrange) => {
    arrange();
    bookmark().title = "B";
    loss = { how: "connection drops", carriedOut: true, answered: 0 };
    fetchMock.mockImplementation(async (request: Request) => {
      if (writes.length > 0) refusal = 400;
      return raindropServer(request);
    });
    expect((await sync()).errors).toHaveLength(1);
    fetchMock.mockImplementation(raindropServer);
    loss = null;
    refusal = null;
    bookmark().title = "C";
    await sync();
    await expectSettled([42, URL_A, "C"]);
  });
});

it("keeps at most one request of sent creations in the storage", async () => {
  bookmarks = Array.from({ length: 250 }, (_, i) => ({
    id: `bm-${i}`,
    parentId: "folder-m1",
    url: `https://example.com/${i}`,
    title: `Item ${i}`,
  }));
  const { set } = browserMock.storage.local;
  await sync();
  const saved = set.mock.calls.flatMap(([items]) =>
    items[STORAGE_KEYS.SENT_CREATIONS] ? [items[STORAGE_KEYS.SENT_CREATIONS].length] : []
  );
  expect(Math.max(...saved)).toBe(100);
  expect(writes).toEqual(Array(3).fill("POST /raindrops"));
  await expectSettled(...(inBrowser() as Item[]));
});

describe("a creation that waits for a readable collection, moved to another folder", () => {
  beforeEach(async () => {
    newBookmark();
    await syncWithoutAnswer();
    bookmark().parentId = "folder-m2";
    unreadableCollection = 42;
  });

  async function syncUnreadThenRead(): Promise<void> {
    await sync();
    expect(bookmarks).toHaveLength(1);
    unreadableCollection = null;
    await sync();
  }

  it("gets no second bookmark when its raindrop was moved there too", async () => {
    raindrops[0].collection = { $id: 43 };
    await syncUnreadThenRead();
    await expectSettled([43, URL_A, "A"]);
  });

  it("gets no second bookmark when a raindrop there has its new URL", async () => {
    bookmark().url = URL_B;
    raindrops.push({ _id: 9, link: URL_B, title: "other", collection: { $id: 43 } });
    await syncUnreadThenRead();
    expect(inBrowser()).toEqual([[43, URL_B, "A"]]);
  });
});

describe("a mapping removed", () => {
  it("during a pass does not stop the edits that the pass has already found", async () => {
    linkedBookmark();
    const [link] = store[STORAGE_KEYS.BOOKMARK_LINKS] as BookmarkLink[];
    bookmarks.push({ id: "bm-2", parentId: "folder-m1", url: URL_B, title: "B" });
    raindrops.push({ _id: 8, link: URL_B, title: "B", collection: { $id: 42 } });
    const second = { ...link, id: "l2", firefoxId: "bm-2", raindropId: 8, url: URL_B, title: "B" };
    store[STORAGE_KEYS.BOOKMARK_LINKS] = [link, { ...second, contentHash: computeBookmarkHash(URL_B, "B") }];
    for (const b of bookmarks) b.title = "edited";
    fetchMock.mockImplementation(async (request: Request) => {
      if (request.method === "PUT" && writes.length === 0) await (await import("./storage")).removeFolderMapping("m1");
      return raindropServer(request);
    });
    const result = await sync();
    expect(result.errors).toEqual([]);
    expectBothSides([42, URL_A, "edited"], [42, URL_B, "edited"]);
  });

  const READ_ON_REMOVAL = [STORAGE_KEYS.SENT_CREATIONS, STORAGE_KEYS.FOLDER_MAPPINGS, STORAGE_KEYS.BOOKMARK_LINKS];
  it.each(READ_ON_REMOVAL)("stays together with its links when %s cannot be read", async (key) => {
    linkedBookmark();
    failReading(key);
    const before = structuredClone(store);
    const { removeFolderMapping } = await import("./storage");
    await expect(removeFolderMapping("m1")).rejects.toThrow("The storage could not be read");
    expect(store).toEqual(before);
  });
});

describe("Disconnect while a pass records its outcome", () => {
  /**
   * Disconnect starts right after the first read of `key` once `armed` says so,
   * and the read answers once it is done, or once it waits for the storage lock.
   */
  function disconnectAfterReading(key: string, armed: () => boolean = () => true): () => Promise<void> {
    let disconnecting = Promise.resolve();
    let done = false;
    const read = browserMock.storage.local.get.getMockImplementation()!;
    browserMock.storage.local.get.mockImplementation(async (keys: string | string[]) => {
      const result = await read(keys);
      if (!done && [keys].flat().includes(key) && armed()) {
        done = true;
        const { resetLocalState } = await import("./storage");
        let reset = false;
        disconnecting = resetLocalState().then(() => void (reset = true));
        for (let tick = 0; tick < 50 && !reset; tick++) await null;
      }
      return result;
    });
    return () => disconnecting;
  }

  async function syncAndDisconnect(disconnected: () => Promise<void>): Promise<void> {
    await sync().catch(() => {});
    await disconnected();
    expect(store).toEqual({});
  }

  it("leaves no time of the last sync", async () => {
    raindrops = [{ _id: 7, link: URL_A, title: "A", collection: { $id: 42 } }];
    await syncAndDisconnect(disconnectAfterReading(STORAGE_KEYS.FOLDER_MAPPINGS, () => browserMock.bookmarks.create.mock.calls.length > 0));
  });

  it("leaves no result of a pass", async () => {
    await syncAndDisconnect(disconnectAfterReading(STORAGE_KEYS.SYNC_STATS));
  });

  it("leaves no result of a failed pass", async () => {
    failReading(STORAGE_KEYS.BOOKMARK_LINKS);
    await syncAndDisconnect(disconnectAfterReading(STORAGE_KEYS.SYNC_STATS));
  });

  it("leaves no result of a pass without mappings", async () => {
    store[STORAGE_KEYS.FOLDER_MAPPINGS] = [];
    await syncAndDisconnect(disconnectAfterReading(STORAGE_KEYS.FOLDER_MAPPINGS));
  });

  /** Disconnect runs to its end right after the first call of `write` for which `isWrite` holds answers. */
  function disconnectAfter(write: Mock<(...args: any[]) => any>, isWrite: (...args: any[]) => boolean = () => true): () => Promise<void> {
    let disconnecting = Promise.resolve();
    let done = false;
    const carryOut = write.getMockImplementation()!;
    write.mockImplementation(async (...args: unknown[]) => {
      const answer = await carryOut(...args);
      if (!done && isWrite(...args)) {
        done = true;
        const { resetLocalState } = await import("./storage");
        disconnecting = resetLocalState();
        await disconnecting;
      }
      return answer;
    });
    return () => disconnecting;
  }

  it("leaves no link of a bookmark created from a raindrop", async () => {
    raindrops = [{ _id: 7, link: URL_A, title: "A", collection: { $id: 42 } }];
    await syncAndDisconnect(disconnectAfter(browserMock.bookmarks.create));
  });

  it("leaves no list of links after a deletion in Raindrop", async () => {
    linkedBookmark();
    bookmarks = [];
    await syncAndDisconnect(disconnectAfter(fetchMock, (request: Request) => request.method === "DELETE"));
  });

  it("leaves no list of links after a deletion in the browser", async () => {
    linkedBookmark();
    raindrops[0].collection = { $id: TRASH };
    await syncAndDisconnect(disconnectAfter(browserMock.bookmarks.remove));
  });

  it("leaves no link of a bookmark sent to Raindrop", async () => {
    newBookmark();
    await syncAndDisconnect(disconnectAfter(fetchMock, (request: Request) => request.method === "POST"));
  });
});

describe("a lock that cannot be read before a pass records its outcome", () => {
  it("fails the pass", async () => {
    store[STORAGE_KEYS.FOLDER_MAPPINGS] = [mapping("m1", 42)];
    let mappingsSaved = false;
    const save = browserMock.storage.local.set.getMockImplementation()!;
    browserMock.storage.local.set.mockImplementation(async (items: Record<string, unknown>) => {
      if (STORAGE_KEYS.FOLDER_MAPPINGS in items) mappingsSaved = true;
      return save(items);
    });
    let failed = false;
    failReading(RECONCILE_LOCK, () => mappingsSaved && !failed && (failed = true));
    await expect(sync()).rejects.toThrow("could not be read");
    expect(store[STORAGE_KEYS.SYNC_STATS]).toMatchObject({ lastSyncStatus: "failed" });
  });
});

describe("a pass that loses its lock while it writes to the browser", () => {
  /** Another pass takes the lock while `write` runs; it ends before the next sync. */
  function anotherPassDuring(write: Mock<(...args: any[]) => any>): void {
    const carryOut = write.getMockImplementation()!;
    write.mockImplementationOnce(async (...args: unknown[]) => {
      store[RECONCILE_LOCK] = { id: "another-pass", timestamp: Date.now() };
      return carryOut(...args);
    });
  }

  async function syncAfterAnotherPass() {
    await sync().catch(() => {});
    delete store[RECONCILE_LOCK];
  }

  it("brings back a deleted bookmark only once", async () => {
    linkedBookmark();
    bookmarks = [];
    raindrops[0].title = "B";
    anotherPassDuring(browserMock.bookmarks.create);
    await syncAfterAnotherPass();
    await sync();
    await expectSettled([42, URL_A, "B"]);
  });

  it("keeps the next edit of a bookmark created from a raindrop", async () => {
    raindrops = [{ _id: 7, link: URL_A, title: "A", collection: { $id: 42 } }];
    anotherPassDuring(browserMock.bookmarks.create);
    await syncAfterAnotherPass();
    bookmarks[0].title = "C";
    await sync();
    await expectSettled([42, URL_A, "C"]);
  });

  it("deletes a bookmark created from a raindrop on both sides", async () => {
    raindrops = [{ _id: 7, link: URL_A, title: "A", collection: { $id: 42 } }];
    anotherPassDuring(browserMock.bookmarks.create);
    await syncAfterAnotherPass();
    bookmarks = [];
    await sync();
    await expectSettled();
  });

  it("keeps the next edit of an adopted bookmark", async () => {
    newBookmark();
    raindrops = [{ _id: 7, link: URL_A, title: "B", collection: { $id: 42 } }];
    anotherPassDuring(browserMock.bookmarks.update);
    await syncAfterAnotherPass();
    bookmark().title = "C";
    await sync();
    await expectSettled([42, URL_A, "C"]);
  });

  it("keeps the next edit in the browser", async () => {
    linkedBookmark();
    raindrops[0].title = "B";
    anotherPassDuring(browserMock.bookmarks.update);
    await syncAfterAnotherPass();
    bookmark().title = "C";
    await sync();
    await expectSettled([42, URL_A, "C"]);
  });
});
