// Deletion safety when a collection changes while its pages are being read.
// Boundary mocks: webextension-polyfill + global fetch; the API client is real.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { BookmarkLink } from "../types/storage";
import { STORAGE_KEYS, DEFAULT_SYNC_SETTINGS } from "../types/storage";
import { computeBookmarkHash } from "../utils/hash";

const { store, browserMock } = vi.hoisted(() => ({
  store: {} as Record<string, unknown>,
  browserMock: {
    storage: { local: { get: vi.fn(), set: vi.fn(), remove: vi.fn() } },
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

import { reconcileAllMappings } from "./syncManager";

const PAGE_SIZE = 50;
const TRASH = -99;

interface Item {
  id: number;
  url: string;
  title: string;
}

let raindrops: Item[]; // collection 42, the mapped one
let elsewhere: Map<number, number>; // raindrop id → its collection outside the mapping
let failedCheck: (() => Response) | null; // replaces the answer to GET /raindrop/{id}
let bookmarks: Item[];
let afterPage: (page: number) => void;

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

async function raindropServer(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace("/rest/v1", "");
  if (request.method === "GET" && path === "/collections") {
    return json({
      result: true,
      items: [
        { _id: 42, title: "source", parent: null },
        { _id: 77, title: "not mapped", parent: null },
      ],
    });
  }
  if (request.method === "GET" && path === "/collections/childrens") return json({ result: true, items: [] });
  if (request.method === "GET" && path === "/raindrops/42") {
    const page = Number(url.searchParams.get("page"));
    const items = raindrops
      .slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)
      .map((r) => ({ _id: r.id, link: r.url, title: r.title, collection: { $id: 42 } }));
    const response = json({ result: true, items, count: raindrops.length });
    afterPage(page);
    return response;
  }
  const single = path.match(/^\/raindrop\/(\d+)$/);
  if (single) {
    const id = Number(single[1]);
    const inCollection = raindrops.some((r) => r.id === id);
    if (request.method === "DELETE") {
      raindrops = raindrops.filter((r) => r.id !== id);
      elsewhere.set(id, TRASH);
      return json({ result: true });
    }
    if (failedCheck) return failedCheck();
    const collectionId = inCollection ? 42 : elsewhere.get(id);
    if (collectionId === undefined) return json({ result: false, errorMessage: "Not found" }, 404);
    return json({ result: true, item: { _id: id, collection: { $id: collectionId }, removed: collectionId === TRASH } });
  }
  throw new Error(`Unexpected request: ${request.method} ${path}`);
}

function moveRaindrop(id: number, collectionId: number): void {
  raindrops = raindrops.filter((r) => r.id !== id);
  elsewhere.set(id, collectionId);
}

function deleteFirstAfterFirstPage(): void {
  afterPage = (page) => {
    if (page === 0) moveRaindrop(1, TRASH);
  };
}

const bookmarkIds = (): number[] => bookmarks.map((b) => b.id);

// A fully synced folder: every raindrop has its bookmark and link.
function syncedItems(count: number): void {
  const items = Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    url: `https://example.com/${i + 1}`,
    title: `Item ${i + 1}`,
  }));
  raindrops = [...items];
  bookmarks = [...items];
  store[STORAGE_KEYS.BOOKMARK_LINKS] = items.map((item): BookmarkLink => ({
    id: `l${item.id}`,
    firefoxId: `bm-${item.id}`,
    raindropId: item.id,
    url: item.url,
    title: item.title,
    lastModified: 0,
    contentHash: computeBookmarkHash(item.url, item.title),
    syncStatus: "synced",
    mappingId: "source",
  }));
}

beforeEach(() => {
  vi.resetAllMocks();
  for (const key of Object.keys(store)) delete store[key];
  store[STORAGE_KEYS.API_TOKEN] = { testToken: "test-token" };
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
  afterPage = () => {};
  elsewhere = new Map();
  failedCheck = null;
  fetchMock.mockImplementation(raindropServer);
  browserMock.storage.local.get.mockImplementation(async (key: string) => (key in store ? { [key]: store[key] } : {}));
  browserMock.storage.local.set.mockImplementation(async (items: Record<string, unknown>) => {
    Object.assign(store, items);
  });
  browserMock.storage.local.remove.mockImplementation(async (key: string) => {
    delete store[key];
  });
  browserMock.bookmarks.get.mockImplementation(async (id: string) => [{ id, title: "source" }]);
  browserMock.bookmarks.getChildren.mockImplementation(async (parentId: string) =>
    bookmarks.map((b) => ({ id: `bm-${b.id}`, title: b.title, url: b.url, parentId }))
  );
  browserMock.bookmarks.remove.mockImplementation(async (id: string) => {
    bookmarks = bookmarks.filter((b) => `bm-${b.id}` !== id);
  });
});

afterEach(() => vi.useRealTimers());

describe("raindrop deleted between two page requests", () => {
  it("keeps the bookmark of an unread raindrop that still exists", async () => {
    syncedItems(51);
    deleteFirstAfterFirstPage();

    const result = await reconcileAllMappings();

    expect(bookmarkIds()).toContain(51);
    expect(result.deletedInBrowser).toBe(0);
  });

  it("keeps it when another raindrop is added and the total stays the same", async () => {
    syncedItems(51);
    const added = { id: 900, url: "https://example.com/900", title: "Item 900" };
    afterPage = (page) => {
      if (page !== 0) return;
      moveRaindrop(1, TRASH);
      raindrops.push(added);
    };
    browserMock.bookmarks.create.mockImplementation(async () => {
      bookmarks.push(added);
      return { id: "bm-900" };
    });

    await reconcileAllMappings();

    expect(bookmarkIds()).toContain(51);
  });

  it("deletes only the bookmark of the deleted raindrop on the next pass", async () => {
    syncedItems(51);
    deleteFirstAfterFirstPage();
    await reconcileAllMappings();
    afterPage = () => {};

    const result = await reconcileAllMappings();

    expect(result.deletedInBrowser).toBe(1);
    expect(result.createdInBrowser).toBe(0);
    expect(bookmarkIds()).toEqual(raindrops.map((r) => r.id));
  });

  it("still deletes an unread raindrop on the next pass when its bookmark was deleted", async () => {
    syncedItems(51);
    bookmarks = bookmarks.filter((b) => b.id !== 51);
    browserMock.bookmarks.get.mockImplementation(async (id: string) => {
      if (id === "bm-51") throw new Error("Bookmark not found");
      return [{ id, title: "source" }];
    });
    deleteFirstAfterFirstPage();
    await reconcileAllMappings();
    afterPage = () => {};

    const result = await reconcileAllMappings();

    expect(result.deletedInRaindrop).toBe(1);
    expect(result.createdInBrowser).toBe(0);
    expect(elsewhere.get(51)).toBe(TRASH);
  });
});

describe("raindrop missing from a complete read", () => {
  it.each([
    ["is in Trash", () => moveRaindrop(1, TRASH)],
    ["was deleted permanently", () => (raindrops = raindrops.filter((r) => r.id !== 1))],
    ["was moved to a collection that is not mapped", () => moveRaindrop(1, 77)],
  ])("deletes its bookmark and no other when the raindrop %s", async (_case, change) => {
    syncedItems(51);
    change();

    const result = await reconcileAllMappings();

    expect(result.deletedInBrowser).toBe(1);
    expect(result.errors).toEqual([]);
    expect(bookmarkIds()).toEqual(raindrops.map((r) => r.id));
  });

  it.each([
    ["is 401", () => json({ result: false }, 401)],
    ["is 403", () => json({ result: false }, 403)],
    ["is 500", () => json({ result: false }, 500)],
    ["has result false", () => json({ result: false })],
    ["has no item", () => json({ result: true })],
    ["has no collection", () => json({ result: true, item: { _id: 1 } })],
    ["has no collection id", () => json({ result: true, item: { _id: 1, collection: {} } })],
  ])("keeps the bookmark and reports an error when the answer to the check %s", async (_case, answer) => {
    vi.useFakeTimers(); // the client waits before it retries a 500
    syncedItems(51);
    moveRaindrop(1, TRASH);
    failedCheck = answer;

    const pass = reconcileAllMappings();
    await vi.runAllTimersAsync();
    const result = await pass;

    expect(bookmarkIds()).toContain(1);
    expect(store[STORAGE_KEYS.BOOKMARK_LINKS]).toHaveLength(51);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("Item 1");
  });
});
