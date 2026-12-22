// A write that Raindrop may have carried out although its answer never arrived.
// Boundary mocks: webextension-polyfill + global fetch + time; the rest is real.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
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
let unreadableCollection: number | null;
let unreadableFolder: string | null;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function carryOut(method: string, path: string, body: any): Response {
  if (method === "POST" && path === "/raindrops") {
    const items = body.items.map((item: Omit<FakeRaindrop, "_id">) => ({ ...item, _id: nextId++ }));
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
      return json({ result: true, items: [42, 43].map((_id) => ({ _id, title: `c${_id}`, parent: null })) });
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
  expect(store[STORAGE_KEYS.BOOKMARK_LINKS] ?? []).toHaveLength(items.length);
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
  unreadableCollection = null;
  unreadableFolder = null;

  fetchMock.mockImplementation(raindropServer);
  const { local } = browserMock.storage;
  local.get.mockImplementation(async (keys: string | string[]) =>
    structuredClone(Object.fromEntries([keys].flat().flatMap((key) => (key in store ? [[key, store[key]]] : []))))
  );
  local.set.mockImplementation(async (items: Record<string, unknown>) => {
    Object.assign(store, structuredClone(items));
  });
  local.remove.mockImplementation(async (keys: string | string[]) => {
    for (const key of [keys].flat()) delete store[key];
  });
  local.clear.mockImplementation(async () => {
    for (const key of Object.keys(store)) delete store[key];
  });

  const api = browserMock.bookmarks;
  api.get.mockImplementation(async (id: string) => {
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
    await expectSettled([42, URL_A, "C"]);
  });

  it("keeps the next URL", async () => {
    bookmark().url = URL_B;
    await sync();
    await expectSettled([42, URL_B, "B"]);
  });

  it("deletes the raindrop when the bookmark was deleted", async () => {
    bookmarks = [];
    await sync();
    await expectSettled();
  });

  it("keeps the next move to another folder", async () => {
    bookmark().parentId = "folder-m2";
    await sync();
    await expectSettled([43, URL_A, "B"]);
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
    await expectSettled([43, URL_A, "C"]);
  });

  it("keeps the move back", async () => {
    bookmark().parentId = "folder-m1";
    await sync();
    await expectSettled([42, URL_A, "A"]);
  });

  it("deletes the raindrop when the bookmark was deleted", async () => {
    bookmarks = [];
    await sync();
    await expectSettled();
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
    bookmark().title = "C";
    await sync();
    await expectSettled([42, URL_A, "B"]);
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
    await expectSettled(...(expected as Item[]));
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
    await expectSettled([42, URL_A, "A"]);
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

  const UNREADABLE: [string, (broken: boolean) => void][] = [
    ["collection", (broken) => void (unreadableCollection = broken ? 42 : null)],
    ["browser folder", (broken) => void (unreadableFolder = broken ? "folder-m1" : null)],
  ];
  it.each(UNREADABLE)("waits for a readable %s", async (_case, setUnreadable) => {
    await syncWithoutAnswer();
    bookmarks = [];
    setUnreadable(true);
    writes = [];
    await sync();
    expect(writes).toEqual([]);
    setUnreadable(false);
    await sync();
    await expectSettled();
  });

  it("keeps two bookmarks with the same URL apart", async () => {
    bookmarks.push({ id: "bm-2", parentId: "folder-m1", url: URL_A, title: "second" });
    await syncWithoutAnswer();
    bookmark().title = "C";
    await sync();
    await expectSettled([42, URL_A, "C"], [42, URL_A, "second"]);
  });

  it("gives a raindrop changed in Raindrop to no other bookmark with the same URL", async () => {
    bookmarks.push({ id: "bm-2", parentId: "folder-m1", url: URL_A, title: "second" });
    await syncWithoutAnswer();
    raindrops[0].title = "other";
    bookmarks[1].title = "C";
    await sync();
    await expectSettled([42, URL_A, "other"], [42, URL_A, "C"]);
  });

  it("is not sent when the sent version cannot be saved", async () => {
    failSaving(STORAGE_KEYS.SENT_CREATIONS);
    const result = await sync();
    expect(result.errors).toHaveLength(1);
    expect(writes).toEqual([]);
  });

  it("leaves nothing behind once the answer has arrived", async () => {
    await sync();
    expect(store[STORAGE_KEYS.SENT_CREATIONS]).toEqual([]);
    await expectSettled([42, URL_A, "A"]);
  });
});

describe("a long list of new bookmarks", () => {
  function manyBookmarks(count: number): void {
    bookmarks = Array.from({ length: count }, (_, i) => ({
      id: `bm-${i}`,
      parentId: "folder-m1",
      url: `https://example.com/${i}`,
      title: `Item ${i}`,
    }));
  }

  it.each([true, false])("settles the part that got no answer (carried out: %s)", async (carriedOut) => {
    manyBookmarks(150);
    await syncWithoutAnswer("headers time out", carriedOut, 1);
    expect(inRaindrop()).toHaveLength(carriedOut ? 150 : 100);
    bookmarks[0].title = "first part";
    bookmarks[149].title = "second part";
    bookmarks.splice(120, 1);
    await sync();
    expect(inRaindrop()).toHaveLength(149);
    await expectSettled(...(inBrowser() as Item[]));
  });

  it("keeps at most one request of sent versions in the storage", async () => {
    manyBookmarks(250);
    const { set } = browserMock.storage.local;
    await sync();
    const saved = set.mock.calls.flatMap(([items]) =>
      items[STORAGE_KEYS.SENT_CREATIONS] ? [items[STORAGE_KEYS.SENT_CREATIONS].length] : []
    );
    expect(Math.max(...saved)).toBe(100);
    expect(writes).toEqual(Array(3).fill("POST /raindrops"));
    await expectSettled(...(inBrowser() as Item[]));
  });
});

describe("a forgotten sent version changes nothing", () => {
  async function remap(id: string, collectionId: number): Promise<void> {
    const { removeFolderMapping, addFolderMapping } = await import("./storage");
    await removeFolderMapping(id);
    await addFolderMapping({ ...mapping(id, collectionId), id: `${id}-again`, firefoxFolderId: `folder-${id}` });
    await sync();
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
    ["the mapping was removed and added again", () => remap("m1", 42)],
    ["Disconnect", disconnect],
    ["Full Resync", fullResync],
  ];

  // Without the sent version the pair is matched by URL, and Raindrop wins.
  it.each(FORGET)("after an update and %s", async (_case, forget) => {
    linkedBookmark();
    bookmark().title = "B";
    await syncWithoutAnswer();
    bookmark().title = "C";
    await forget();
    await expectSettled([42, URL_A, "B"]);
  });

  // Without the sent version the raindrop is a new one, and it gets a bookmark.
  it.each(FORGET)("after a creation and %s", async (_case, forget) => {
    newBookmark();
    await syncWithoutAnswer();
    bookmarks = [];
    await forget();
    await expectSettled([42, URL_A, "A"]);
  });
});

it("still sends the edits that a pass has found when their mapping is removed during the pass", async () => {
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

// The answer came, so a raindrop with the same URL found later is someone else's.
it("forgets a creation that Raindrop refused", async () => {
  newBookmark();
  refusal = 400;
  expect((await sync()).errors).toHaveLength(1);
  refusal = null;
  bookmarks = [];
  raindrops = [{ _id: 8, link: URL_A, title: "A", collection: { $id: 42 } }];
  await sync();
  await expectSettled([42, URL_A, "A"]);
});

// The same version found in Raindrop later is someone else's edit, so Raindrop wins.
it("forgets the sent version of an update that Raindrop refused", async () => {
  linkedBookmark();
  bookmark().title = "B";
  refusal = 400;
  expect((await sync()).errors).toHaveLength(1);
  refusal = null;
  raindrops[0].title = "B";
  bookmark().title = "C";
  await sync();
  await expectSettled([42, URL_A, "B"]);
});

it("keeps the links when Full Resync cannot forget the sent creations", async () => {
  linkedBookmark();
  const remove = browserMock.storage.local.remove.getMockImplementation()!;
  browserMock.storage.local.remove.mockImplementation(async (keys: string | string[]) => {
    if ([keys].flat().includes(STORAGE_KEYS.SENT_CREATIONS)) throw new Error("Storage failed");
    return remove(keys);
  });
  const { performFullResync } = await import("./syncManager");
  await finish(performFullResync()).catch(() => {});
  expect(store[STORAGE_KEYS.BOOKMARK_LINKS]).toHaveLength(1);
});
