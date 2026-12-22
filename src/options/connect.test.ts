// Save & Connect and Update Token, with the real background behind the page: only the browser and the network are fake.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageRequest, MessageResponse, SyncStatus } from "../types/messages";
import { DEFAULT_SYNC_SETTINGS, STORAGE_KEYS } from "../types/storage";
import { mapping, setupOptionsTest } from "./optionsTestHelpers";

const OLD_TOKEN = "example-old-token";
const NEW_TOKEN = "example-new-token";
const INVALID = "Invalid token. Please check your Test Token and try again.";

const UNVERIFIED = "Could not verify the token. Please try again.";

const noAnswer = () => new Promise<Response>(() => {});
const failures: [string, () => Promise<Response>, string][] = [
  ["the network is down", async () => Promise.reject(new TypeError("Failed to fetch")), UNVERIFIED],
  ["Raindrop answers 500", async () => json({}, 500), UNVERIFIED],
  ["Raindrop answers 429", async () => json({}, 429), UNVERIFIED],
  ["Raindrop answers 403", async () => json({}, 403), UNVERIFIED],
  ["Raindrop does not answer", noAnswer, UNVERIFIED],
  ["the answer never ends", async () => new Response(new ReadableStream()), UNVERIFIED],
  ["Raindrop rejects the token", async () => json({}, 401), INVALID],
];

const { browser, el, openOptions, storageChanged } = setupOptionsTest();

let stored: Record<string, unknown>;
let answerToNewToken: (request: Request) => Promise<Response>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const user = (fullName: string) => json({ result: true, user: { _id: 1, fullName } });
/** Replaces the storage and tells the listeners which keys changed, as the browser does. */
function store(next: Record<string, unknown>): void {
  const before = stored;
  stored = next;
  const keys = [...new Set([...Object.keys(before), ...Object.keys(next)])].filter((key) => before[key] !== next[key]);
  if (keys.length) storageChanged(Object.fromEntries(keys.map((key) => [key, { oldValue: before[key], newValue: next[key] }])));
}
const sent = (action: string) => browser.runtime.sendMessage.mock.calls.filter(([message]) => message.action === action).length;
const storedToken = () => stored[STORAGE_KEYS.API_TOKEN];
const connectionText = () => el("connection-status").querySelector(".status-text").textContent;

beforeEach(async () => {
  stored = {
    [STORAGE_KEYS.API_TOKEN]: { testToken: OLD_TOKEN },
    [STORAGE_KEYS.FOLDER_MAPPINGS]: [{ ...mapping }],
    [STORAGE_KEYS.SYNC_SETTINGS]: { ...DEFAULT_SYNC_SETTINGS, enabled: true },
  };
  browser.storage.local.get.mockImplementation(async () => structuredClone(stored));
  browser.storage.local.set.mockImplementation(async (items) => store({ ...stored, ...structuredClone(items) }));
  browser.storage.local.remove.mockImplementation(async (key) => {
    const { [key]: _removed, ...rest } = stored;
    store(rest);
  });
  browser.storage.local.clear.mockImplementation(async () => store({}));
  browser.bookmarks.getTree.mockResolvedValue([]);

  vi.stubGlobal("fetch", async (request: Request) => {
    if (request.headers.get("Authorization") === `Bearer ${NEW_TOKEN}`) return answerToNewToken(request);
    return request.url.endsWith("/user") ? user("Old User") : json({ result: true, items: [] });
  });
  for (const level of ["log", "info", "warn"] as const) vi.spyOn(console, level).mockImplementation(() => {});

  await import("../background/index");
  const background = browser.runtime.onMessage.addListener.mock.calls[0][0] as (request: MessageRequest) => Promise<MessageResponse>;
  browser.runtime.sendMessage.mockImplementation(background);
});

function pressConnect(token: string): unknown {
  el("api-token").value = token;
  return el("save-token-btn").fire("click");
}

async function finish(click: unknown): Promise<void> {
  let finished = false;
  void Promise.resolve(click).then(() => (finished = true));
  // Second by second: the message under test disappears by itself after a few seconds.
  for (let second = 0; second < 120 && !finished; second++) await vi.advanceTimersByTimeAsync(1000);
  expect(finished).toBe(true);
}

const connectWith = (token: string) => finish(pressConnect(token));

describe("Update Token", () => {
  it.each(failures)("keeps the saved token when %s", async (_name, answer, message) => {
    answerToNewToken = answer;
    await openOptions();

    await connectWith(NEW_TOKEN);

    expect(storedToken()).toEqual({ testToken: OLD_TOKEN });
    expect(el("sync-status-msg").textContent).toBe(message);
  });

  it.each(failures)("leaves the page as it was when %s", async (_name, answer) => {
    answerToNewToken = answer;
    await openOptions();
    expect(connectionText()).toBe("Connected as Old User");

    await connectWith(NEW_TOKEN);

    expect(connectionText()).toBe("Connected as Old User");
    expect(el("mappings-list").innerHTML).toContain(`data-id="${mapping.id}"`);
    expect(el("api-token").value).toBe(NEW_TOKEN);
    expect(el("save-token-btn").textContent).toBe("Update Token");
    for (const id of ["save-token-btn", "add-mapping-btn", "sync-now-btn", "full-resync-btn", "enable-sync"]) {
      expect(el(id).disabled, id).toBe(false);
    }
  });
});

describe("Save & Connect", () => {
  beforeEach(() => {
    delete stored[STORAGE_KEYS.API_TOKEN];
  });

  it.each(failures)("saves nothing and stays disconnected when %s", async (_name, answer, message) => {
    answerToNewToken = answer;
    await openOptions();

    await connectWith(NEW_TOKEN);

    expect(storedToken()).toBeUndefined();
    expect(el("sync-status-msg").textContent).toBe(message);
    expect(connectionText()).toBe("Not connected");
    expect(el("api-token").value).toBe(NEW_TOKEN);
    expect(el("save-token-btn").textContent).toBe("Save & Connect");
    expect(el("save-token-btn").disabled).toBe(false);
  });
});

it("calls a token invalid when it has a character that cannot be sent in a request", async () => {
  await openOptions();

  await connectWith("example-tok€n");

  expect(el("sync-status-msg").textContent).toBe(INVALID);
  expect(storedToken()).toEqual({ testToken: OLD_TOKEN });
});

describe("the saved token is gone while the page is open", () => {
  it("shows that Raindrop rejected it and keeps the mappings", async () => {
    stored[STORAGE_KEYS.API_TOKEN] = { testToken: NEW_TOKEN };
    answerToNewToken = async () => user("New User");
    await openOptions();
    answerToNewToken = async () => json({}, 401);

    await browser.runtime.sendMessage({ action: "getCollections" });
    await vi.advanceTimersByTimeAsync(1000);

    expect(connectionText()).toBe("Not connected");
    expect(el("save-token-btn").textContent).toBe("Save & Connect");
    expect(el("sync-now-btn").disabled).toBe(true);
    expect(el("mappings-list").innerHTML).toContain(`data-id="${mapping.id}"`);
  });

  it("shows a disconnect made in the popup", async () => {
    await openOptions();

    await browser.runtime.sendMessage({ action: "logout" });
    await vi.advanceTimersByTimeAsync(1000);

    expect(connectionText()).toBe("Not connected");
    expect(el("mappings-list").innerHTML).not.toContain(`data-id="${mapping.id}"`);
  });
});

describe("another page saves a token", () => {
  let answer!: (response: Response) => void;
  let saving: Promise<MessageResponse>;

  beforeEach(() => {
    answerToNewToken = () => new Promise((resolve) => (answer = resolve));
  });

  async function startSaving(): Promise<void> {
    saving = browser.runtime.sendMessage({ action: "saveApiToken", data: NEW_TOKEN });
    await vi.advanceTimersByTimeAsync(0);
  }

  async function finishSaving(): Promise<void> {
    answerToNewToken = async () => user("New User");
    answer(user("New User"));
    await saving;
    await vi.advanceTimersByTimeAsync(1000);
  }

  it.each([
    ["first", undefined, "Not connected"],
    ["new", { testToken: OLD_TOKEN }, "Connected as Old User"],
  ])("shows the account of the %s token", async (_name, before, textBefore) => {
    stored[STORAGE_KEYS.API_TOKEN] = before;
    await startSaving();
    await openOptions();
    expect(connectionText()).toBe(textBefore);

    await finishSaving();

    expect(connectionText()).toBe("Connected as New User");
    expect(el("save-token-btn").textContent).toBe("Update Token");
    expect(el("add-mapping-btn").disabled).toBe(false);
  });

  it("keeps the text typed in the token field", async () => {
    await startSaving();
    await openOptions();
    el("api-token").value = "example-typed-token";

    await finishSaving();

    expect(connectionText()).toBe("Connected as New User");
    expect(el("api-token").value).toBe("example-typed-token");
  });

  it("leaves the list of browser folders alone, so a chosen folder stays chosen", async () => {
    await startSaving();
    await openOptions();
    const before = sent("getFirefoxBookmarkTree");

    await finishSaving();

    expect(connectionText()).toBe("Connected as New User");
    expect(sent("getFirefoxBookmarkTree")).toBe(before);
  });

  it("leaves the button of a running sync disabled", async () => {
    await startSaving();
    await openOptions();
    el("sync-now-btn").disabled = true;

    await finishSaving();

    expect(connectionText()).toBe("Connected as New User");
    expect(el("sync-now-btn").disabled).toBe(true);
  });

  it("shows a connection without a name when the name cannot be read", async () => {
    await startSaving();
    await openOptions();
    answerToNewToken = async () => json({}, 403);
    answer(user("New User"));
    await saving;
    await vi.advanceTimersByTimeAsync(1000);

    expect(connectionText()).toBe("Connected");
    expect(el("sync-now-btn").disabled).toBe(false);
  });

  it("ignores a late answer about the token that was there when the page opened", async () => {
    stored[STORAGE_KEYS.API_TOKEN] = { testToken: NEW_TOKEN };
    const opening = openOptions();
    await vi.advanceTimersByTimeAsync(0);

    await browser.runtime.sendMessage({ action: "saveApiToken", data: OLD_TOKEN });
    await vi.advanceTimersByTimeAsync(1000);
    answer(user("New User"));
    await opening;

    expect(connectionText()).toBe("Connected as Old User");
  });

  it("ignores a late answer about a token that is already gone", async () => {
    await openOptions();
    await startSaving();
    answer(user("New User"));
    await saving;
    await vi.advanceTimersByTimeAsync(0);

    await browser.runtime.sendMessage({ action: "logout" });
    answer(user("New User"));
    await vi.advanceTimersByTimeAsync(1000);

    expect(connectionText()).toBe("Not connected");
  });
});

it.each([
  ["replaces the saved token", { testToken: OLD_TOKEN }],
  ["saves the first token", undefined],
])("%s after a successful check", async (_name, before) => {
  stored[STORAGE_KEYS.API_TOKEN] = before;
  answerToNewToken = async () => user("New User");
  await openOptions();

  await connectWith(NEW_TOKEN);

  expect(storedToken()).toEqual({ testToken: NEW_TOKEN });
  expect(connectionText()).toBe("Connected as New User");
});

it("reads the account and the lists once on the first connection", async () => {
  delete stored[STORAGE_KEYS.API_TOKEN];
  answerToNewToken = async () => user("New User");
  await openOptions();

  await connectWith(NEW_TOKEN);

  expect(["getUser", "getCollections", "getFirefoxBookmarkTree"].map(sent)).toEqual([0, 1, 1]);
});

it("disconnects when the saved token is entered again and Raindrop rejects it", async () => {
  answerToNewToken = async () => user("New User");
  stored[STORAGE_KEYS.API_TOKEN] = { testToken: NEW_TOKEN };
  await openOptions();
  expect(connectionText()).toBe("Connected as New User");
  answerToNewToken = async () => json({}, 401);

  await connectWith(NEW_TOKEN);

  expect(storedToken()).toBeUndefined();
  expect(connectionText()).toBe("Not connected");
  expect(el("sync-status-msg").textContent).toBe(INVALID);
});

it("shows the new account in the popup after a switch to another account", async () => {
  const popupName = async () => ((await browser.runtime.sendMessage({ action: "getSyncStatus" })).data as SyncStatus).userName;
  answerToNewToken = async () => user("New User");
  await openOptions();
  expect(await popupName()).toBe("Old User");

  await connectWith(NEW_TOKEN);

  expect(await popupName()).toBe("New User");
});

it("does not bring the old account back to the popup when its name arrives after the switch", async () => {
  const popupStatus = () => browser.runtime.sendMessage({ action: "getSyncStatus" });
  let answer!: (response: Response) => void;
  answerToNewToken = () => new Promise((resolve) => (answer = resolve));
  stored[STORAGE_KEYS.API_TOKEN] = { testToken: NEW_TOKEN };
  const early = popupStatus();
  await vi.advanceTimersByTimeAsync(0);

  await browser.runtime.sendMessage({ action: "saveApiToken", data: OLD_TOKEN });
  answer(user("New User"));
  await early;

  expect(((await popupStatus()).data as SyncStatus).userName).toBe("Old User");
});

it("keeps the new token when Raindrop rejects the previous one after the switch", async () => {
  let answer!: (response: Response) => void;
  answerToNewToken = () => new Promise((resolve) => (answer = resolve));
  stored[STORAGE_KEYS.API_TOKEN] = { testToken: NEW_TOKEN };
  const early = browser.runtime.sendMessage({ action: "getSyncStatus" });
  await vi.advanceTimersByTimeAsync(0);

  await browser.runtime.sendMessage({ action: "saveApiToken", data: OLD_TOKEN });
  answer(json({}, 401));
  await early;

  expect(storedToken()).toEqual({ testToken: OLD_TOKEN });
});

it("keeps the new token when it is saved while the rejected one is being removed", async () => {
  stored[STORAGE_KEYS.API_TOKEN] = { testToken: NEW_TOKEN };
  answerToNewToken = async () => json({}, 401);
  const remove = browser.storage.local.remove.getMockImplementation()!;
  browser.storage.local.remove.mockImplementationOnce((key) => new Promise((resolve) => setTimeout(() => resolve(remove(key)), 100)));
  const rejected = browser.runtime.sendMessage({ action: "getSyncStatus" });
  await vi.advanceTimersByTimeAsync(50);

  const saving = browser.runtime.sendMessage({ action: "saveApiToken", data: OLD_TOKEN });
  await vi.advanceTimersByTimeAsync(100);
  await Promise.all([rejected, saving]);

  expect(storedToken()).toEqual({ testToken: OLD_TOKEN });
});

it("keeps the collections of the current account when those of the previous one arrive later", async () => {
  let answerCollections!: (response: Response) => void;
  answerToNewToken = async (request) => {
    if (request.url.endsWith("/user")) return user("New User");
    if (request.url.endsWith("/collections")) return new Promise((resolve) => (answerCollections = resolve));
    return json({ result: true, items: [] });
  };
  await openOptions();
  await browser.runtime.sendMessage({ action: "saveApiToken", data: NEW_TOKEN });
  await vi.advanceTimersByTimeAsync(1000);
  await browser.runtime.sendMessage({ action: "saveApiToken", data: OLD_TOKEN });
  await vi.advanceTimersByTimeAsync(1000);
  el("raindrop-collection").appendChild.mockClear();

  answerCollections(json({ result: true, items: [{ _id: 7, title: "Previous", count: 0 }] }));
  await vi.advanceTimersByTimeAsync(1000);

  expect(connectionText()).toBe("Connected as Old User");
  expect(el("raindrop-collection").appendChild).not.toHaveBeenCalled();
});

describe("two pages check tokens at the same time", () => {
  let answerFirst!: (response: Response) => void;
  let first: Promise<MessageResponse>;

  beforeEach(async () => {
    answerToNewToken = () => new Promise((resolve) => (answerFirst = resolve));
    first = browser.runtime.sendMessage({ action: "saveApiToken", data: NEW_TOKEN });
    await vi.advanceTimersByTimeAsync(0);
  });

  it("keeps the token entered last when the first check ends last", async () => {
    await browser.runtime.sendMessage({ action: "saveApiToken", data: "example-last-token" });
    answerFirst(user("New User"));

    expect(await first).toEqual({ success: false, tokenCheck: "unverified" });
    expect(storedToken()).toEqual({ testToken: "example-last-token" });
  });

  it("accepts the same token on both", async () => {
    answerToNewToken = async () => user("New User");
    await browser.runtime.sendMessage({ action: "saveApiToken", data: NEW_TOKEN });
    answerFirst(user("New User"));

    expect((await first).success).toBe(true);
    expect(storedToken()).toEqual({ testToken: NEW_TOKEN });
  });

  it("saves the first token when the last one could not be written", async () => {
    browser.storage.local.set.mockRejectedValueOnce(new Error("Storage is full"));
    await browser.runtime.sendMessage({ action: "saveApiToken", data: "example-last-token" });
    answerFirst(user("New User"));

    expect((await first).success).toBe(true);
    expect(storedToken()).toEqual({ testToken: NEW_TOKEN });
  });

  it("saves the first token when the last one is rejected", async () => {
    await browser.runtime.sendMessage({ action: "saveApiToken", data: "example-tok€n" });
    answerFirst(user("New User"));

    expect((await first).success).toBe(true);
    expect(storedToken()).toEqual({ testToken: NEW_TOKEN });
  });
});

it("ends up connected when the old token is rejected just before the new one is saved", async () => {
  answerToNewToken = async () => {
    answerToNewToken = async () => user("New User");
    await browser.storage.local.remove(STORAGE_KEYS.API_TOKEN);
    return user("New User");
  };
  await openOptions();
  const [listener] = browser.storage.onChanged.addListener.mock.calls[0];
  // The browser may deliver both changes after the page got its answer, while the lists are loading.
  browser.storage.onChanged.addListener.mock.calls[0][0] = (...change: unknown[]) => void setTimeout(() => listener(...change), 100);
  browser.bookmarks.getTree.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve([]), 1000)));

  await connectWith(NEW_TOKEN);

  expect(storedToken()).toEqual({ testToken: NEW_TOKEN });
  expect(connectionText()).toBe("Connected as New User");
});

describe("Disconnect during the check", () => {
  let answer!: (response: Response) => void;
  let connecting: unknown;

  beforeEach(async () => {
    answerToNewToken = () => new Promise((resolve) => (answer = resolve));
    await openOptions();
    connecting = pressConnect(NEW_TOKEN);
    await vi.advanceTimersByTimeAsync(0);
  });

  it("on this page leaves no token", async () => {
    el("disconnect-btn").fire("click");
    el("disconnect-btn").fire("click");
    await vi.advanceTimersByTimeAsync(0);
    answer(user("New User"));
    await finish(connecting);

    expect(storedToken()).toBeUndefined();
    expect(connectionText()).toBe("Not connected");
  });

  it("from the popup leaves no token", async () => {
    await browser.runtime.sendMessage({ action: "logout" });
    answer(user("New User"));
    await finish(connecting);

    expect(storedToken()).toBeUndefined();
  });

  it("leaves no token when the check ends before the disconnect does", async () => {
    let clearAlarms!: () => void;
    browser.alarms.clearAll.mockReturnValue(new Promise<void>((resolve) => (clearAlarms = resolve)));
    const disconnecting = browser.runtime.sendMessage({ action: "logout" });
    browser.storage.local.clear.mockResolvedValue();
    answer(user("New User"));
    await finish(connecting);
    clearAlarms();
    await disconnecting;

    expect(storedToken()).toBeUndefined();
  });
});

it("says why when the checked token cannot be saved", async () => {
  answerToNewToken = async () => user("New User");
  await openOptions();
  browser.storage.local.set.mockRejectedValue(new Error("Storage is full"));

  await connectWith(NEW_TOKEN);

  expect(el("sync-status-msg").textContent).toBe("Storage is full");
  expect(connectionText()).toBe("Connected as Old User");
});

it("says that the token could not be verified when the background does not answer", async () => {
  await openOptions();
  browser.runtime.sendMessage.mockRejectedValue(new Error("Receiving end does not exist"));

  await connectWith(NEW_TOKEN);

  expect(el("sync-status-msg").textContent).toBe(UNVERIFIED);
});

describe("with Debug Mode on", () => {
  /** Looks inside errors too: an HTTP error carries the headers of its request. */
  function mentions(value: unknown, text: string, seen = new Set<unknown>()): boolean {
    if (typeof value === "string") return value.includes(text);
    if (typeof value !== "object" || value === null || seen.has(value)) return false;
    seen.add(value);
    const parts = Reflect.ownKeys(value).map((key) => Reflect.get(value, key));
    if (value instanceof Headers) value.forEach((header) => parts.push(header));
    return parts.some((part) => mentions(part, text, seen));
  }

  it.each([["the token is saved", async () => user("New User"), "Connected as New User"], ...failures])(
    "keeps the new token out of the console and the log history when %s",
    async (_name, answer, message) => {
      answerToNewToken = answer;
      await openOptions();
      await browser.runtime.sendMessage({ action: "updateSettings", data: { debugMode: true } });

      await connectWith(NEW_TOKEN);

      expect(el("sync-status-msg").textContent).toBe(message);
      const history = (await browser.runtime.sendMessage({ action: "getLogHistory" })).data;
      const printed = [console.log, console.info, console.warn, console.error].map((method) => vi.mocked(method).mock.calls);
      expect(mentions(history, "saveApiToken")).toBe(true);
      expect(mentions(printed, "saveApiToken")).toBe(true);
      expect(mentions(history, NEW_TOKEN)).toBe(false);
      expect(mentions(printed, NEW_TOKEN)).toBe(false);
    }
  );

  it.each<[string, () => Promise<Response>]>([
    ["is refused", async () => json({}, 403)],
    ["gets no answer", noAnswer],
  ])("keeps the saved token out of the logs when an ordinary request %s", async (_name, answer) => {
    answerToNewToken = answer;
    stored[STORAGE_KEYS.API_TOKEN] = { testToken: NEW_TOKEN };

    await finish(browser.runtime.sendMessage({ action: "getCollections" }));

    const history = (await browser.runtime.sendMessage({ action: "getLogHistory" })).data;
    expect(mentions(history, "Message handler error: getCollections")).toBe(true);
    expect(mentions(history, NEW_TOKEN)).toBe(false);
    expect(mentions(vi.mocked(console.error).mock.calls, NEW_TOKEN)).toBe(false);
  });
});
