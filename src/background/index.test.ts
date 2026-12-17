// The message contract between the background and the popup/options pages.

import { expect, it, vi } from "vitest";
import type { MessageRequest, MessageResponse } from "../types/messages";

const { browserMock, syncManager } = vi.hoisted(() => {
  const event = () => ({ addListener: vi.fn() });
  return {
    browserMock: {
      runtime: { onMessage: event(), onInstalled: event(), onStartup: event() },
      alarms: { onAlarm: event() },
      storage: { local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) } },
    },
    syncManager: { reconcileAllMappings: vi.fn(), getSyncStatus: vi.fn(), setupPeriodicSync: vi.fn() },
  };
});

vi.mock("webextension-polyfill", () => ({ default: browserMock }));
vi.mock("./syncManager", () => syncManager);
vi.mock("./bookmarkListeners", () => ({ registerBookmarkListeners: vi.fn() }));
vi.mock("./raindropApi", () => ({}));

it("tells the page that asked for a sync when another one is running", async () => {
  await import("./index");
  const handle = browserMock.runtime.onMessage.addListener.mock.calls[0][0] as (request: MessageRequest) => Promise<MessageResponse>;
  syncManager.reconcileAllMappings.mockResolvedValue({ busy: true, errors: [] });
  // The status asks Raindrop for the user name, behind all the requests of the running sync.
  syncManager.getSyncStatus.mockReturnValue(new Promise(() => {}));

  expect(await handle({ action: "triggerSync" })).toMatchObject({ success: true, data: { busy: true } });
});
