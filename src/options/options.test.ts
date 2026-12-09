import { describe, expect, it, vi } from "vitest";
import type { MessageResponse } from "../types/messages";
import { STORAGE_KEYS } from "../types/storage";
import { setupOptionsTest } from "./optionsTestHelpers";

const { browser, el, loadOptions, openOptions, respond, state } = setupOptionsTest();

function storageChanged(...keys: string[]): void {
  const listener = browser.storage.onChanged.addListener.mock.calls[0][0];
  listener(Object.fromEntries(keys.map((key) => [key, {}])), "local");
}

describe("Options Enable Sync state", () => {
  it.each([true, false])("shows saved enabled=%s after mappings load", async (enabled) => {
    state.settings.enabled = enabled;
    await openOptions();
    expect(el("enable-sync").checked).toBe(enabled);
    expect(el("enable-sync").disabled).toBe(false);
  });

  it.each(["getSettings", "getFolderMappings"])("renders correctly when %s resolves first", async (first) => {
    const savedMappings = state.mappings;
    state.mappings = [];
    state.settings.enabled = false;
    await openOptions();
    state.mappings = savedMappings;
    state.settings.enabled = true;
    const resolve = new Map<string, (value: MessageResponse) => void>();
    browser.runtime.sendMessage.mockImplementation(
      ({ action }) =>
        new Promise<MessageResponse>((done) => {
          resolve.set(action, done);
        })
    );
    storageChanged(STORAGE_KEYS.SYNC_SETTINGS, STORAGE_KEYS.FOLDER_MAPPINGS);
    await vi.advanceTimersByTimeAsync(300);
    resolve.get(first)!(respond({ action: first }));
    await vi.advanceTimersByTimeAsync(0);
    const second = first === "getSettings" ? "getFolderMappings" : "getSettings";
    resolve.get(second)!(respond({ action: second }));
    await vi.advanceTimersByTimeAsync(0);
    expect(el("enable-sync").checked).toBe(true);
    expect(el("enable-sync").disabled).toBe(false);
  });

  it("refreshes after a popup changes settings while Options stays open", async () => {
    await openOptions();
    for (const enabled of [false, true]) {
      state.settings.enabled = enabled;
      storageChanged(STORAGE_KEYS.SYNC_SETTINGS);
      await vi.advanceTimersByTimeAsync(300);
      expect(el("enable-sync").checked).toBe(enabled);
    }
  });

  it.each(["getSyncStats", "getSyncErrors", "getFirefoxBookmarkTree", "getCollections"])(
    "keeps popup changes made while %s is still loading",
    async (delayedAction) => {
      state.settings.enabled = false;
      let finishLoad!: (response: MessageResponse) => void;
      const pending = new Promise<MessageResponse>((resolve) => {
        finishLoad = resolve;
      });
      browser.runtime.sendMessage.mockImplementation(async (message) => (message.action === delayedAction ? pending : respond(message)));
      const initialize = await loadOptions();
      const loading = initialize();
      await vi.advanceTimersByTimeAsync(0);
      expect(browser.runtime.sendMessage).toHaveBeenCalledWith({ action: delayedAction, data: undefined });

      state.settings.enabled = true;
      // Browser events only reach listeners already registered at this point.
      for (const [listener] of browser.storage.onChanged.addListener.mock.calls) {
        listener({ [STORAGE_KEYS.SYNC_SETTINGS]: {} }, "local");
      }
      await vi.advanceTimersByTimeAsync(300);
      finishLoad(respond({ action: delayedAction }));
      await loading;
      expect(el("enable-sync").checked).toBe(true);
      expect(el("enable-sync").disabled).toBe(false);
    }
  );

  it("saves a toggle while the remote collection picker is still loading", async () => {
    let finishLoad!: (response: MessageResponse) => void;
    const pending = new Promise<MessageResponse>((resolve) => {
      finishLoad = resolve;
    });
    browser.runtime.sendMessage.mockImplementation(async (message) => (message.action === "getCollections" ? pending : respond(message)));
    const initialize = await loadOptions();
    const loading = initialize();
    await vi.advanceTimersByTimeAsync(0);
    expect(el("enable-sync").disabled).toBe(false);

    el("enable-sync").checked = false;
    el("enable-sync").fire("change");
    await vi.advanceTimersByTimeAsync(0);
    expect(state.settings.enabled).toBe(false);
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith({ action: "updateSettings", data: { enabled: false } });
    finishLoad(respond({ action: "getCollections" }));
    await loading;
    expect(el("enable-sync").checked).toBe(false);
  });

  it("turns off and disables controls when the last mapping is removed", async () => {
    await openOptions();
    state.mappings = [];
    storageChanged(STORAGE_KEYS.FOLDER_MAPPINGS);
    await vi.advanceTimersByTimeAsync(300);
    expect(el("enable-sync").checked).toBe(false);
    expect(el("enable-sync").disabled).toBe(true);
  });

  it("clears the toggle after disconnect", async () => {
    await openOptions();
    el("disconnect-btn").fire("click");
    el("disconnect-btn").fire("click");
    await vi.advanceTimersByTimeAsync(0);
    expect(el("enable-sync").checked).toBe(false);
    expect(el("enable-sync").disabled).toBe(true);
    expect(state.settings.enabled).toBe(false);
  });

  it("should restore the saved toggle when a valid token follows an invalid one", async () => {
    const validToken = "valid-test-token";
    let savedToken = "";
    browser.runtime.sendMessage.mockImplementation(async (message) => {
      switch (message.action) {
        case "isAuthenticated":
          return { success: true, data: Boolean(savedToken) };
        case "saveApiToken":
          savedToken = typeof message.data === "string" ? message.data : "";
          return { success: true };
        case "clearApiToken":
          savedToken = "";
          return { success: true };
        case "getUser":
          return savedToken === validToken ? respond(message) : { success: false, error: "Invalid token" };
        default:
          return respond(message);
      }
    });
    await openOptions();

    const tokenInput = el("api-token");
    const connectButton = el("save-token-btn");
    tokenInput.value = "invalid-test-token";
    await connectButton.fire("click");
    expect(el("sync-status-msg").textContent).toContain("Invalid token");

    tokenInput.value = validToken;
    await connectButton.fire("click");
    expect(el("sync-status-msg").textContent).toContain("Connected as");
    expect(el("enable-sync").checked).toBe(true);
    expect(el("enable-sync").disabled).toBe(false);
  });

  it("reads saved settings after a successful toggle without relying on storage events", async () => {
    await openOptions();
    browser.runtime.sendMessage.mockClear();
    el("enable-sync").checked = false;
    el("enable-sync").fire("change");
    await vi.advanceTimersByTimeAsync(0);
    expect(state.settings.enabled).toBe(false);
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith({ action: "getSettings", data: undefined });
    storageChanged(STORAGE_KEYS.FOLDER_MAPPINGS);
    await vi.advanceTimersByTimeAsync(300);
    expect(el("enable-sync").checked).toBe(false);
  });

  it.each(["rejected response", "transport error", "backend normalization"])("shows stored value after %s", async (failure) => {
    state.settings.enabled = false;
    await openOptions();
    browser.runtime.sendMessage.mockImplementation(async (message) => {
      if (message.action !== "updateSettings") return respond(message);
      if (failure === "transport error") throw new Error("Background unavailable");
      if (failure === "rejected response") return { success: false, error: "Cannot save" };
      return { success: true, data: { ...state.settings } };
    });
    el("enable-sync").checked = true;
    el("enable-sync").fire("change");
    await vi.advanceTimersByTimeAsync(0);
    expect(el("enable-sync").checked).toBe(false);
    if (failure !== "backend normalization") {
      expect(el("sync-status-msg").textContent).toBe("Failed to save settings");
    }
  });

  it("should restore the saved toggle when saving and rereading settings both fail", async () => {
    await openOptions();
    browser.runtime.sendMessage.mockRejectedValue(new Error("Background unavailable"));

    const toggle = el("enable-sync");
    toggle.checked = false;
    toggle.fire("change");
    await vi.advanceTimersByTimeAsync(0);

    expect(toggle.checked).toBe(true);
    expect(el("sync-status-msg").textContent).toBe("Failed to save settings");
  });
});
