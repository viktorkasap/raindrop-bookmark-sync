import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { MessageRequest, MessageResponse } from '../types/messages';
import { DEFAULT_SYNC_SETTINGS, STORAGE_KEYS } from '../types/storage';

const browser = vi.hoisted(() => ({
  runtime: {
    getManifest: () => ({ version: 'test' }),
    sendMessage: vi.fn<(request: MessageRequest) => Promise<MessageResponse>>(),
  },
  storage: { onChanged: { addListener: vi.fn() } },
  bookmarks: {
    onCreated: { addListener: vi.fn() },
    onRemoved: { addListener: vi.fn() },
    onChanged: { addListener: vi.fn() },
    onMoved: { addListener: vi.fn() },
  },
}));
vi.mock('webextension-polyfill', () => ({ default: browser }));

function element() {
  const listeners = new Map<string, () => unknown>();
  const classList = { add: vi.fn(), remove: vi.fn() };
  return {
    checked: false,
    disabled: false,
    textContent: '',
    innerHTML: '',
    classList,
    addEventListener: (type: string, handler: () => unknown) => listeners.set(type, handler),
    fire: (type: string) => listeners.get(type)?.(),
    querySelector: () => ({ textContent: '', classList }),
    querySelectorAll: () => [],
  };
}

const mapping = {
  id: 'm1',
  firefoxFolderId: 'folder',
  raindropCollectionId: 42,
  folderName: 'Work',
  raindropCollectionName: 'Work',
  depth: 0,
};

async function openOptions(respond: (request: MessageRequest) => MessageResponse | Promise<MessageResponse>) {
  const elements = new Map<string, ReturnType<typeof element>>();
  const onReady = vi.fn<(type: string, handler: () => Promise<void>) => void>();
  browser.runtime.sendMessage.mockImplementation(async (request) => respond(request));
  vi.stubGlobal('document', {
    getElementById: (id: string) => {
      const existing = elements.get(id);
      if (existing) return existing;
      const created = element();
      elements.set(id, created);
      return created;
    },
    createElement: element,
    addEventListener: onReady,
  });
  await import('./options');
  await onReady.mock.calls[0][1]();
  const orderToggle = elements.get('sync-order');
  if (!orderToggle) throw new Error('Missing order toggle');
  return orderToggle;
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([
  { connected: false, mappings: [mapping] },
  { connected: true, mappings: [] },
])('should keep the order toggle disabled when either prerequisite is missing (%j)', async ({ connected, mappings }) => {
  const toggle = await openOptions(({ action }) => {
    if (action === 'isAuthenticated') return { success: true, data: connected };
    if (action === 'getUser') return { success: true, data: { fullName: 'Test' } };
    if (action === 'getFolderMappings') return { success: true, data: mappings };
    if (action === 'getSettings') return { success: true, data: DEFAULT_SYNC_SETTINGS };
    return { success: false };
  });

  await toggle.fire('change');

  expect(toggle.disabled).toBe(true);
  expect(browser.runtime.sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'updateSettings' }));
});

it('should stay disabled when the last mapping is removed during a save', async () => {
  let mappings = [mapping];
  let finishSave!: (response: MessageResponse) => void;
  const response = new Promise<MessageResponse>((resolve) => { finishSave = resolve; });
  const toggle = await openOptions(({ action }) => {
    if (action === 'isAuthenticated') return { success: true, data: true };
    if (action === 'getUser') return { success: true, data: { fullName: 'Test' } };
    if (action === 'getFolderMappings') return { success: true, data: mappings };
    if (action === 'getSettings') return { success: true, data: DEFAULT_SYNC_SETTINGS };
    if (action === 'updateSettings') return response;
    return { success: false };
  });
  expect(toggle.disabled).toBe(false);
  toggle.checked = true;
  const saving = toggle.fire('change');
  expect(toggle.disabled).toBe(true);

  mappings = [];
  const onStorageChanged = browser.storage.onChanged.addListener.mock.calls[0][0];
  onStorageChanged({ [STORAGE_KEYS.FOLDER_MAPPINGS]: {} }, 'local');
  await vi.advanceTimersByTimeAsync(300);
  finishSave({ success: true });
  await saving;

  expect(toggle.disabled).toBe(true);
  expect(toggle.checked).toBe(false);
});
