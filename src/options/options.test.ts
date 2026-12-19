import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MessageResponse } from "../types/messages";
import { STORAGE_KEYS } from "../types/storage";
import { setupOptionsTest } from "./optionsTestHelpers";

const { browser, el, loadOptions, openOptions, respond, state, storageChanged, storeSettings } = setupOptionsTest();

async function selectInterval(minutes: string): Promise<void> {
  el("sync-interval").value = minutes;
  el("sync-interval").fire("change");
  await vi.advanceTimersByTimeAsync(0);
}

async function setToggle(id: string, checked: boolean): Promise<void> {
  el(id).checked = checked;
  el(id).fire("change");
  await vi.advanceTimersByTimeAsync(0);
}

describe("Options Enable Sync state", () => {
  it.each([true, false])("shows saved enabled=%s after mappings load", async (enabled) => {
    state.settings.enabled = enabled;
    await openOptions();
    expect(el("enable-sync").checked).toBe(enabled);
    expect(el("enable-sync").disabled).toBe(false);
  });

  it.each(["settings", "mappings"])("renders correctly when %s arrive first", async (first) => {
    const savedMappings = state.mappings;
    state.mappings = [];
    state.settings.enabled = false;
    await openOptions();
    state.mappings = savedMappings;
    const arrive: Record<string, () => Promise<unknown>> = {
      settings: async () => storeSettings({ ...state.settings, enabled: true }),
      mappings: async () => {
        storageChanged({ [STORAGE_KEYS.FOLDER_MAPPINGS]: {} });
        await vi.advanceTimersByTimeAsync(300);
      },
    };
    await arrive[first]();
    await arrive[first === "settings" ? "mappings" : "settings"]();
    expect(el("enable-sync").checked).toBe(true);
    expect(el("enable-sync").disabled).toBe(false);
  });

  it("refreshes after a popup changes settings while Options stays open", async () => {
    await openOptions();
    for (const enabled of [false, true]) {
      storeSettings({ ...state.settings, enabled });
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

      // Browser events only reach listeners already registered at this point.
      storeSettings({ ...state.settings, enabled: true });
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

    await setToggle("enable-sync", false);
    expect(state.settings.enabled).toBe(false);
    expect(browser.runtime.sendMessage).toHaveBeenCalledWith({ action: "updateSettings", data: { enabled: false } });
    finishLoad(respond({ action: "getCollections" }));
    await loading;
    expect(el("enable-sync").checked).toBe(false);
  });

  it("turns off and disables controls when the last mapping is removed", async () => {
    await openOptions();
    state.mappings = [];
    storageChanged({ [STORAGE_KEYS.FOLDER_MAPPINGS]: {} });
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
    browser.runtime.sendMessage.mockImplementation(async () => {
      state.settings = { ...state.settings, enabled: false, syncInterval: 15 };
      return { success: true };
    });
    await setToggle("enable-sync", false);
    expect(el("enable-sync").checked).toBe(false);
    expect(el("sync-interval").value).toBe("15");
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
    await setToggle("enable-sync", true);
    expect(el("enable-sync").checked).toBe(false);
    if (failure !== "backend normalization") {
      expect(el("sync-status-msg").textContent).toBe("Failed to save settings");
    }
  });

  describe("when the background is unavailable and settings cannot be read again", () => {
    beforeEach(async () => {
      state.settings = { ...state.settings, enabled: true, syncInterval: 15, debugMode: true };
      await openOptions();
      browser.runtime.sendMessage.mockRejectedValue(new Error("Background unavailable"));
      browser.storage.local.get.mockRejectedValue(new Error("Storage unavailable"));
    });

    it.each(["enable-sync", "debug-mode"])("restores the saved value of %s", async (id) => {
      await setToggle(id, false);
      expect(el(id).checked).toBe(true);
      expect(el("sync-status-msg").textContent).toBe("Failed to save settings");
    });

    it("restores the saved sync interval", async () => {
      await selectInterval("60");
      expect(el("sync-interval").value).toBe("15");
      expect(el("sync-status-msg").textContent).toBe("Failed to save settings");
    });
  });

  describe("when a save fails and the next settings read never ends", () => {
    beforeEach(async () => {
      state.settings = { ...state.settings, enabled: true, syncInterval: 15, debugMode: true };
      await openOptions();
      browser.runtime.sendMessage.mockRejectedValue(new Error("Background unavailable"));
      browser.storage.local.get.mockReturnValue(new Promise(() => {}));
    });

    it.each(["enable-sync", "debug-mode"])("restores the saved value of %s", async (id) => {
      await setToggle(id, false);
      expect(el(id).checked).toBe(true);
    });

    it("restores the saved sync interval", async () => {
      await selectInterval("60");
      expect(el("sync-interval").value).toBe("15");
    });
  });

  describe("when settings change while an action is still running", () => {
    beforeEach(async () => {
      browser.runtime.sendMessage.mockImplementation(async (message) => {
        switch (message.action) {
          case "getFirefoxBookmarkTree":
            return { success: true, data: [{ id: "new-folder", title: "New", children: [] }] };
          case "triggerSync":
          case "performFullResync":
          case "addFolderMapping":
            return new Promise<MessageResponse>(() => {});
          default:
            return respond(message);
        }
      });
      await openOptions();
      el("firefox-folder").value = "new-folder";
      el("raindrop-collection").value = "2";
    });

    it.each([
      ["sync-now-btn", 1],
      ["full-resync-btn", 2],
      ["add-mapping-btn", 1],
    ])("keeps %s disabled and shows the new settings", async (id, clicks) => {
      for (let i = 0; i < clicks; i++) void el(id).fire("click");
      await vi.advanceTimersByTimeAsync(0);
      expect(el(id).disabled).toBe(true);

      storeSettings({ ...state.settings, enabled: false, syncInterval: 30 });
      await vi.advanceTimersByTimeAsync(1000);
      expect(el(id).disabled).toBe(true);
      expect(el("enable-sync").checked).toBe(false);
      expect(el("sync-interval").value).toBe("30");
    });
  });

  it("keeps Sync Now disabled when the last mapping is removed during the sync", async () => {
    await openOptions();
    let finishSync!: () => void;
    browser.runtime.sendMessage.mockImplementation(async (message) => {
      if (message.action !== "triggerSync") return respond(message);
      await new Promise<void>((resolve) => {
        finishSync = resolve;
      });
      return { success: false, error: "Sync stopped" };
    });
    void el("sync-now-btn").fire("click");
    await vi.advanceTimersByTimeAsync(0);

    state.mappings = [];
    storageChanged({ [STORAGE_KEYS.FOLDER_MAPPINGS]: {} });
    await vi.advanceTimersByTimeAsync(300);
    finishSync();
    await vi.advanceTimersByTimeAsync(0);
    expect(el("sync-now-btn").textContent).toBe("Sync Now");
    expect(el("sync-now-btn").disabled).toBe(true);
  });

  it("shows the stored value when the background saved it but its answer was lost", async () => {
    await openOptions();
    browser.runtime.sendMessage.mockImplementation(async (message) => {
      respond(message);
      throw new Error("The message port closed");
    });
    await selectInterval("60");
    expect(el("sync-interval").value).toBe("60");
  });

  describe("when the settings cannot be read at page open", () => {
    const warning = "Could not read the saved settings. The page shows the defaults.";
    const warningShown = () => el("settings-unknown").textContent;

    beforeEach(() => {
      state.settings = { ...state.settings, enabled: true, syncInterval: 60, debugMode: true };
      browser.storage.local.get.mockRejectedValue(new Error("Storage unavailable"));
    });

    it("shows the defaults and keeps saying so", async () => {
      await openOptions();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(el("sync-interval").value).toBe("5");
      expect(el("enable-sync").checked).toBe(false);
      expect(el("debug-mode").checked).toBe(false);
      expect(warningShown()).toBe(warning);
    });

    it("keeps saying so after a failed save", async () => {
      await openOptions();
      browser.runtime.sendMessage.mockRejectedValue(new Error("Background unavailable"));
      await selectInterval("30");
      expect(el("sync-interval").value).toBe("5");
      expect(el("sync-status-msg").textContent).toBe("Failed to save settings");
      expect(warningShown()).toBe(warning);
    });

    it("shows the saved settings without the warning once a change event brings them", async () => {
      await openOptions();
      storeSettings({ ...state.settings, syncInterval: 30 });
      expect(el("sync-interval").value).toBe("30");
      expect(warningShown()).toBe("");
    });

    it("does not warn when another read succeeded before the first one failed", async () => {
      let failRead!: () => void;
      browser.storage.local.get.mockImplementation(async (key) => ({ [key]: { ...state.settings } }));
      browser.storage.local.get.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            failRead = () => reject(new Error("Storage unavailable"));
          })
      );
      browser.runtime.sendMessage.mockImplementation(async (message) =>
        message.action === "updateSettings" ? { success: false, error: "Cannot save" } : respond(message)
      );
      const initialize = await loadOptions();
      const loading = initialize();
      await vi.advanceTimersByTimeAsync(0);
      await selectInterval("30");
      failRead();
      await loading;
      expect(el("sync-interval").value).toBe("60");
      expect(warningShown()).toBe("");
    });
  });

  it("shows the defaults when nothing is stored yet", async () => {
    browser.storage.local.get.mockResolvedValue({});
    await openOptions();
    expect(el("sync-interval").value).toBe("5");
    expect(el("enable-sync").checked).toBe(false);
    expect(el("debug-mode").checked).toBe(false);
    expect(el("settings-unknown").textContent).toBe("");
  });

  it("keeps showing the saved interval when the token stops working", async () => {
    state.settings.syncInterval = 15;
    browser.runtime.sendMessage.mockImplementation(async (message) =>
      message.action === "getUser" ? { success: false, error: "Invalid token" } : respond(message)
    );
    await openOptions();
    el("api-token").value = "invalid-test-token";
    browser.runtime.sendMessage.mockImplementation(async (message) =>
      message.action === "saveApiToken" || message.action === "clearApiToken"
        ? { success: true }
        : { success: false, error: "Invalid token" }
    );
    await el("save-token-btn").fire("click");
    expect(el("sync-interval").value).toBe("15");
  });

  it("ignores an earlier read that finishes after a newer change", async () => {
    await openOptions();
    const oldSettings = { ...state.settings };
    let finishRead!: () => void;
    browser.storage.local.get.mockImplementationOnce(async (key) => {
      await new Promise<void>((resolve) => {
        finishRead = resolve;
      });
      return { [key]: oldSettings };
    });
    browser.runtime.sendMessage.mockResolvedValueOnce({ success: false, error: "Cannot save" });
    await setToggle("debug-mode", true);
    storeSettings({ ...state.settings, syncInterval: 60 });
    finishRead();
    await vi.advanceTimersByTimeAsync(0);
    expect(el("sync-interval").value).toBe("60");
    expect(el("debug-mode").checked).toBe(false);
  });

  describe("when the background answers late and settings cannot be read again", () => {
    let answers: (() => void)[];

    beforeEach(async () => {
      await openOptions();
      browser.storage.local.get.mockRejectedValue(new Error("Storage unavailable"));
      answers = [];
      browser.runtime.sendMessage.mockImplementation(async (message) => {
        const response = respond(message);
        if (message.action === "updateSettings") await new Promise<void>((resolve) => answers.push(resolve));
        return response;
      });
    });

    async function answer(index: number): Promise<void> {
      answers[index]();
      await vi.advanceTimersByTimeAsync(0);
    }

    it("keeps the last saved interval when two changes are answered in reverse order", async () => {
      await selectInterval("15");
      await selectInterval("60");
      await answer(1);
      await answer(0);
      expect(el("sync-interval").value).toBe("60");
    });

    it("keeps a saved interval while another control is being saved", async () => {
      await selectInterval("60");
      await setToggle("debug-mode", true);
      await answer(1);
      expect(el("sync-interval").value).toBe("60");
      expect(el("debug-mode").checked).toBe(true);
      await answer(0);
      expect(el("sync-interval").value).toBe("60");
      expect(el("debug-mode").checked).toBe(true);
    });

    it("shows the defaults after disconnect even when a save is answered later", async () => {
      storeSettings({ ...state.settings, debugMode: true });
      await selectInterval("60");
      el("disconnect-btn").fire("click");
      el("disconnect-btn").fire("click");
      await vi.advanceTimersByTimeAsync(0);
      await answer(0);
      expect(el("sync-interval").value).toBe("5");
      expect(el("debug-mode").checked).toBe(false);
      expect(el("enable-sync").checked).toBe(false);
    });
  });
});
