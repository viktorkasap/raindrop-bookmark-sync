import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const browser = vi.hoisted(() => ({ runtime: { sendMessage: vi.fn(), getManifest: vi.fn(), openOptionsPage: vi.fn() } }));
vi.mock("webextension-polyfill", () => ({ default: browser }));

function element() {
  const listeners = new Map<string, () => unknown>();
  return {
    textContent: "",
    disabled: false,
    checked: false,
    dataset: {},
    classList: { add: vi.fn(), remove: vi.fn() },
    addEventListener: (name: string, handler: () => unknown) => listeners.set(name, handler),
    fire: (name: string) => listeners.get(name)!(),
  };
}

const elements = new Map<string, ReturnType<typeof element>>();
const el = (id: string) => elements.get(id)!;

async function openPopup(busy: boolean): Promise<void> {
  browser.runtime.sendMessage.mockImplementation(async ({ action }: { action: string }) =>
    action === "triggerSync"
      ? { success: true, data: { busy } }
      : {
          success: true,
          data: { isAuthenticated: true, isEnabled: true, isSyncing: busy, mappingsCount: 1, linksCount: 1, lastSyncTime: 0 },
        }
  );
  let initialize: () => Promise<void> = async () => {};
  vi.stubGlobal("document", {
    getElementById: (id: string) => {
      if (!elements.has(id)) elements.set(id, element());
      return el(id);
    },
    addEventListener: (_name: string, handler: () => Promise<void>) => {
      initialize = handler;
    },
  });
  await import("./popup");
  await initialize();
}

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  elements.clear();
  browser.runtime.getManifest.mockReturnValue({ version: "test" });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Sync Now in the popup", () => {
  it("says for a few seconds that a sync is already running", async () => {
    await openPopup(true);

    el("sync-now-btn").fire("click");
    await vi.advanceTimersByTimeAsync(1);
    expect(el("sync-now-btn")).toMatchObject({ textContent: "Sync is already running", disabled: true });

    await vi.advanceTimersByTimeAsync(5000);
    expect(el("sync-now-btn")).toMatchObject({ textContent: "Sync Now", disabled: false });
  });

  it("is ready again at once after its own sync", async () => {
    await openPopup(false);

    el("sync-now-btn").fire("click");
    await vi.advanceTimersByTimeAsync(1);

    expect(el("sync-now-btn")).toMatchObject({ textContent: "Sync Now", disabled: false });
  });
});
