import { afterEach, beforeEach, vi } from "vitest";
import type { MessageRequest, MessageResponse } from "../types/messages";
import { DEFAULT_SYNC_SETTINGS, DEFAULT_SYNC_STATS, STORAGE_KEYS } from "../types/storage";
import type { FolderMapping, SyncSettings } from "../types/storage";

const browser = vi.hoisted(() => ({
  runtime: {
    sendMessage: vi.fn<(message: MessageRequest) => Promise<MessageResponse>>(),
    getManifest: vi.fn(),
    onMessage: { addListener: vi.fn() },
    onInstalled: { addListener: vi.fn() },
    onStartup: { addListener: vi.fn() },
  },
  alarms: { get: vi.fn(), create: vi.fn(), clear: vi.fn(), clearAll: vi.fn(), onAlarm: { addListener: vi.fn() } },
  storage: {
    local: {
      get: vi.fn<(key: string) => Promise<Record<string, unknown>>>(),
      set: vi.fn<(items: Record<string, unknown>) => Promise<void>>(),
      remove: vi.fn<(key: string) => Promise<void>>(),
      clear: vi.fn<() => Promise<void>>(),
    },
    onChanged: { addListener: vi.fn() },
  },
  bookmarks: {
    getTree: vi.fn(),
    onCreated: { addListener: vi.fn(), removeListener: vi.fn() },
    onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
    onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
    onMoved: { addListener: vi.fn(), removeListener: vi.fn() },
  },
}));
vi.mock("webextension-polyfill", () => ({ default: browser }));

function element() {
  const listeners = new Map<string, () => unknown>();
  const children = new Map<string, { textContent: string; classList: { add: () => void; remove: () => void } }>();
  return {
    checked: false,
    disabled: false,
    value: "",
    textContent: "",
    innerHTML: "",
    dataset: {} as Record<string, string>,
    classList: { add: vi.fn(), remove: vi.fn(), toggle: vi.fn() },
    addEventListener: (name: string, handler: () => unknown) => listeners.set(name, handler),
    fire: (name: string) => listeners.get(name)!(),
    querySelector: (selector: string) => {
      if (!children.has(selector)) children.set(selector, { textContent: "", classList: { add: vi.fn(), remove: vi.fn() } });
      return children.get(selector)!;
    },
    querySelectorAll: () => [],
    appendChild: vi.fn(),
  };
}

export const mapping: FolderMapping = {
  id: "m1",
  firefoxFolderId: "folder",
  raindropCollectionId: 1,
  folderName: "Work",
  raindropCollectionName: "Work",
  depth: 0,
  lastSync: 0,
};

export function setupOptionsTest() {
  const state = {
    settings: { ...DEFAULT_SYNC_SETTINGS, enabled: true },
    mappings: [{ ...mapping }],
  };
  const elements = new Map<string, ReturnType<typeof element>>();
  let initialize: (() => Promise<void>) | undefined;
  const el = (id: string) => elements.get(id)!;

  function storageChanged(changes: Record<string, { oldValue?: unknown; newValue?: unknown }>): void {
    for (const [listener] of browser.storage.onChanged.addListener.mock.calls) listener(changes, "local");
  }

  function storeSettings(settings: SyncSettings | undefined): void {
    state.settings = settings ?? { ...DEFAULT_SYNC_SETTINGS };
    storageChanged({ [STORAGE_KEYS.SYNC_SETTINGS]: settings ? { newValue: { ...settings } } : {} });
  }

  function respond({ action, data }: MessageRequest): MessageResponse {
    switch (action) {
      case "isAuthenticated":
        return { success: true, data: true };
      case "getUser":
        return { success: true, data: { fullName: "Test User" } };
      case "getFolderMappings":
        return { success: true, data: [...state.mappings] };
      case "getSyncStats":
        return { success: true, data: DEFAULT_SYNC_STATS };
      case "getSyncErrors":
      case "getFirefoxBookmarkTree":
      case "getCollections":
        return { success: true, data: [] };
      case "updateSettings":
        storeSettings({ ...state.settings, ...(data as Partial<SyncSettings>) });
        return { success: true, data: { ...state.settings } };
      case "logout":
        state.mappings = [];
        storeSettings(undefined);
        return { success: true };
      default:
        throw new Error(`Unexpected message: ${action}`);
    }
  }

  async function loadOptions(): Promise<() => Promise<void>> {
    await import("./options");
    if (!initialize) throw new Error("Options did not register its initializer");
    return initialize;
  }

  async function openOptions(): Promise<void> {
    const start = await loadOptions();
    await start();
  }

  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    state.settings = { ...DEFAULT_SYNC_SETTINGS, enabled: true };
    state.mappings = [{ ...mapping }];
    elements.clear();
    initialize = undefined;
    browser.runtime.getManifest.mockReturnValue({ version: "test" });
    browser.runtime.sendMessage.mockImplementation(async (message) => respond(message));
    browser.storage.local.get.mockImplementation(async (key) => ({ [key]: { ...state.settings } }));
    vi.stubGlobal("document", {
      getElementById: (id: string) => {
        if (!elements.has(id)) elements.set(id, element());
        return el(id);
      },
      createElement: element,
      addEventListener: (_name: string, handler: () => Promise<void>) => {
        initialize = handler;
      },
    });
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  return { browser, el, loadOptions, openOptions, respond, state, storageChanged, storeSettings };
}
