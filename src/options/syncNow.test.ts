import { describe, expect, it, vi } from "vitest";
import { setupOptionsTest } from "./optionsTestHelpers";

const { browser, el, openOptions, respond } = setupOptionsTest();

describe("Options Sync Now feedback", () => {
  it.each([
    { busy: true, expected: "A sync is already running. Try again when it finishes." },
    { busy: undefined, expected: "Already up to date — nothing to sync." },
  ])("with busy $busy says: $expected", async ({ busy, expected }) => {
    browser.runtime.sendMessage.mockImplementation(async (message) =>
      message.action === "triggerSync" ? { success: true, data: { busy, push: {}, pull: {} } } : respond(message)
    );
    await openOptions();

    el("sync-now-btn").fire("click");
    await vi.advanceTimersByTimeAsync(1000);

    expect(el("sync-status-msg").textContent).toBe(expected);
    expect(el("sync-now-btn").disabled).toBe(false);
  });
});

describe("Options Add Mapping feedback", () => {
  it("says that the folder is added but not synced yet when a sync is already running", async () => {
    browser.runtime.sendMessage.mockImplementation(async (message) => {
      switch (message.action) {
        case "getFirefoxBookmarkTree":
          return { success: true, data: [{ id: "new-folder", title: "Reading", children: [] }] };
        case "getCollections":
          return { success: true, data: [{ _id: 5, title: "Reading" }] };
        case "addFolderMapping":
          return { success: true };
        case "performInitialSync":
          return { success: true, data: { busy: true, errors: [] } };
        default:
          return respond(message);
      }
    });
    await openOptions();
    el("firefox-folder").value = "new-folder";
    el("raindrop-collection").value = "5";

    el("add-mapping-btn").fire("click");
    await vi.advanceTimersByTimeAsync(0);

    expect(el("sync-status-msg").textContent).toBe(
      "Mapping added. A sync is already running. When it finishes, press Sync Now to sync this folder."
    );
  });
});
