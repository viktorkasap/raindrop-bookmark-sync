// Save & Connect and Update Token, with the real background behind the page: only the browser and the network are fake.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageRequest, MessageResponse } from "../types/messages";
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

const { browser, el, openOptions } = setupOptionsTest();

let stored: Record<string, unknown>;
let answerToNewToken: () => Promise<Response>;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const user = (fullName: string) => json({ result: true, user: { _id: 1, fullName } });
const storedToken = () => stored[STORAGE_KEYS.API_TOKEN];
const connectionText = () => el("connection-status").querySelector(".status-text").textContent;

beforeEach(async () => {
  stored = {
    [STORAGE_KEYS.API_TOKEN]: { testToken: OLD_TOKEN },
    [STORAGE_KEYS.FOLDER_MAPPINGS]: [{ ...mapping }],
    [STORAGE_KEYS.SYNC_SETTINGS]: { ...DEFAULT_SYNC_SETTINGS, enabled: true },
  };
  browser.storage.local.get.mockImplementation(async () => structuredClone(stored));
  browser.storage.local.set.mockImplementation(async (items) => void Object.assign(stored, structuredClone(items)));
  browser.storage.local.remove.mockImplementation(async (key) => void delete stored[key]);
  browser.storage.local.clear.mockImplementation(async () => void (stored = {}));
  browser.bookmarks.getTree.mockResolvedValue([]);

  vi.stubGlobal("fetch", async (request: Request) => {
    if (request.headers.get("Authorization") === `Bearer ${NEW_TOKEN}`) return answerToNewToken();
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
