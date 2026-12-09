import { afterEach, beforeEach, vi } from "vitest";
import type { MessageRequest, MessageResponse } from "../types/messages";
import { DEFAULT_SYNC_SETTINGS, DEFAULT_SYNC_STATS } from "../types/storage";
import type { FolderMapping } from "../types/storage";

const browser = vi.hoisted(() => ({
  runtime: {
    sendMessage: vi.fn<(message: MessageRequest) => Promise<MessageResponse>>(),
    getManifest: vi.fn(),
  },
  storage: { onChanged: { addListener: vi.fn() } },
  bookmarks: {
    onCreated: { addListener: vi.fn() },
    onRemoved: { addListener: vi.fn() },
    onChanged: { addListener: vi.fn() },
    onMoved: { addListener: vi.fn() },
  },
}));
vi.mock("webextension-polyfill", () => ({ default: browser }));

function element() {
  const listeners = new Map<string, () => unknown>();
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
    querySelector: () => ({ textContent: "", classList: { add: vi.fn(), remove: vi.fn() } }),
    querySelectorAll: () => [],
    appendChild: vi.fn(),
  };
}

const mapping: FolderMapping = {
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

  function respond({ action, data }: MessageRequest): MessageResponse {
    switch (action) {
      case "isAuthenticated":
        return { success: true, data: true };
      case "getUser":
        return { success: true, data: { fullName: "Test User" } };
      case "getSettings":
        return { success: true, data: { ...state.settings } };
      case "getFolderMappings":
        return { success: true, data: [...state.mappings] };
      case "getSyncStats":
        return { success: true, data: DEFAULT_SYNC_STATS };
      case "getSyncErrors":
      case "getFirefoxBookmarkTree":
      case "getCollections":
        return { success: true, data: [] };
      case "updateSettings":
        Object.assign(state.settings, data);
        return { success: true, data: { ...state.settings } };
      case "logout":
        state.settings = { ...DEFAULT_SYNC_SETTINGS };
        state.mappings = [];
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

  return { browser, el, loadOptions, openOptions, respond, state };
}
