import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SYNC_SETTINGS, DEFAULT_SYNC_STATS } from '../types/storage';
import type { FolderMapping } from '../types/storage';
import type { MessageResponse } from '../types/messages';

const browser = vi.hoisted(() => ({
  runtime: { sendMessage: vi.fn(), getManifest: vi.fn() },
  storage: { onChanged: { addListener: vi.fn() } },
  bookmarks: {
    onCreated: { addListener: vi.fn() }, onRemoved: { addListener: vi.fn() },
    onChanged: { addListener: vi.fn() }, onMoved: { addListener: vi.fn() },
  },
}));
vi.mock('webextension-polyfill', () => ({ default: browser }));

function element() {
  const listeners = new Map<string, () => unknown>();
  return {
    checked: false, disabled: false, value: '', textContent: '', innerHTML: '',
    dataset: {} as Record<string, string>,
    classList: { add: vi.fn(), remove: vi.fn(), toggle: vi.fn() },
    addEventListener: (name: string, handler: () => unknown) => listeners.set(name, handler),
    fire: (name: string) => listeners.get(name)!(),
    querySelector: () => ({ textContent: '', classList: { add: vi.fn(), remove: vi.fn() } }),
    querySelectorAll: () => [],
    appendChild: vi.fn(),
  };
}

const mapping: FolderMapping = {
  id: 'm1', firefoxFolderId: 'folder', raindropCollectionId: 1,
  folderName: 'Work', raindropCollectionName: 'Work', depth: 0, lastSync: 0,
};
let elements: Map<string, ReturnType<typeof element>>;
let initialize: () => Promise<void>;
const el = (id: string) => elements.get(id)!;

function respond({ action }: { action: string }): MessageResponse {
  switch (action) {
    case 'isAuthenticated': return { success: true, data: true };
    case 'getUser': return { success: true, data: { fullName: 'Test User' } };
    case 'getSettings': return { success: true, data: { ...DEFAULT_SYNC_SETTINGS, enabled: true } };
    case 'getFolderMappings': return { success: true, data: [mapping] };
    case 'getSyncStats': return { success: true, data: DEFAULT_SYNC_STATS };
    case 'getSyncErrors':
    case 'getFirefoxBookmarkTree':
    case 'getCollections': return { success: true, data: [] };
    default: throw new Error(`Unexpected message: ${action}`);
  }
}

async function openOptions(): Promise<void> {
  await import('./options');
  await initialize();
}

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  elements = new Map();
  browser.runtime.getManifest.mockReturnValue({ version: 'test' });
  browser.runtime.sendMessage.mockImplementation(async (message) => respond(message));
  vi.stubGlobal('document', {
    getElementById: (id: string) => {
      if (!elements.has(id)) elements.set(id, element());
      return el(id);
    },
    createElement: element,
    addEventListener: (_name: string, handler: () => Promise<void>) => { initialize = handler; },
  });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Options Full Resync feedback', () => {
  async function runFullResync(): Promise<void> {
    el('full-resync-btn').fire('click');
    el('full-resync-btn').fire('click');
    await vi.advanceTimersByTimeAsync(0);
  }

  it.each([
    { success: true, errors: [], expected: 'Full resync completed successfully.', isError: false },
    { success: false, errors: ['Could not read test collection'], expected: 'Full resync incomplete — 1 error(s). See Sync Errors for details.', isError: true },
    { success: true, errors: ['Could not read test collection'], expected: 'Full resync incomplete — 1 error(s). See Sync Errors for details.', isError: true },
    { success: false, errors: [], expected: 'Full resync did not complete.', isError: true },
  ])('renders actual result $success with $errors', async ({ success, errors, expected, isError }) => {
    let completed = false;
    browser.runtime.sendMessage.mockImplementation(async (message) => {
      if (message.action === 'performFullResync') {
        completed = true;
        return { success: true, data: { success, errors, results: [] } };
      }
      if (message.action === 'getSyncErrors') return {
        success: true, data: completed ? errors.map((message) => ({ type: 'sync', message })) : [],
      };
      return respond(message);
    });
    await openOptions();
    browser.runtime.sendMessage.mockClear();
    await runFullResync();
    expect(el('sync-status-msg').textContent).toBe(expected);
    expect(el('sync-status-msg').classList.toggle).toHaveBeenLastCalledWith('is-error', isError);
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith({ action: 'getSyncErrors', data: undefined });
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith({ action: 'getSyncStats', data: undefined });
    expect(el('sync-errors-list').innerHTML).toContain(errors.length ? 'sync-error-item' : 'No errors');
    expect(el('full-resync-btn').disabled).toBe(false);
  });

  it.each(['rejected response', 'transport error'])('shows failure for %s', async (failure) => {
    browser.runtime.sendMessage.mockImplementation(async (message) => {
      if (message.action !== 'performFullResync') return respond(message);
      if (failure === 'transport error') throw new Error('Background unavailable');
      return { success: false, error: 'Background unavailable' };
    });
    await openOptions();
    await runFullResync();
    expect(el('sync-status-msg').textContent).toBe(failure === 'transport error'
      ? 'Failed to perform full resync' : 'Full resync failed: Background unavailable');
    expect(el('sync-status-msg').classList.toggle).toHaveBeenLastCalledWith('is-error', true);
    expect(el('full-resync-btn').disabled).toBe(false);
  });

  it('clears the previous error panel on a successful retry without a storage event', async () => {
    let errors = ['Could not read test collection'];
    browser.runtime.sendMessage.mockImplementation(async (message) => {
      if (message.action === 'performFullResync') return { success: true, data: { success: !errors.length, errors, results: [] } };
      if (message.action === 'getSyncErrors') return { success: true, data: errors.map((message) => ({ type: 'sync', message })) };
      return respond(message);
    });
    await openOptions();
    await runFullResync();
    expect(el('sync-errors-list').innerHTML).toContain('sync-error-item');
    errors = [];
    await runFullResync();
    expect(el('sync-status-msg').textContent).toBe('Full resync completed successfully.');
    expect(el('sync-errors-list').innerHTML).toContain('No errors');
    expect(el('sync-status-msg').classList.toggle).toHaveBeenLastCalledWith('is-error', false);
  });
});
