# Test scenarios: live regression suite

The checklist for live verification of the extension in Chrome and Firefox: how to drive each browser, the scenarios, and the "change → re-test" map. Unit and integration tests are not here (see [tooling.md](tooling.md)). Add a scenario whenever a feature lands, and update the map so regressions get caught.

## How to run

- **Proof on both sides.** Every claim needs a proof read back through the browser bookmarks API (`chrome.bookmarks` / `browser.bookmarks`) and the Raindrop API, not the UI alone.
- **Test data.** Use a Raindrop account made for testing when you can. On any account, create, change and delete only collections with the `AITEST_` prefix and the bookmarks in them, and only your own test folders in the browser test profile: if the account also holds real data, this rule is what keeps a run from changing it. Clean up after a run (`.agents/skills/writing-tests/scripts/raindrop.sh clean`). If a test wipes extension storage (Disconnect), snapshot it (`storage.local`) first and restore it after.
- **Token.** How to get the test token and where it is kept: "Test token" in [tooling.md](tooling.md#test-token). Before a run, check the token with `GET /rest/v1/user`: it must answer 200. Never print a token, put it in a report, or put it in a URL. In extension storage the token is the object `api_token` = `{testToken}`, not a string.
- **Manual sync during a run.** Set `syncInterval=60` and `enabled:false` (`updateSettings`), so the alarm does not take the reconcile lock from a manual `triggerSync`. Turn auto-sync on only in the scenarios about it. After each sync, read `getLogHistory` and the stored sync errors: any error or warning is a finding, even when the end state is right.

### Chrome

- The MCP server `chrome-ext` in `.mcp.json` launches an isolated Chrome with `--load-extension=dist/chrome`. If that Chrome ignores the flag, install the build with `install_extension` (path `dist/chrome`); the extension id stays the same and storage is kept. Read the id from `list_extensions` or `chrome://extensions`.
- Right after `install_extension`, call `reload_extension`: otherwise Chrome can keep running an old copy of the background script.
- Rebuild, then reload: `npm run build:chrome` → `reload_extension`.
- `options_ui` is embedded in `chrome://extensions` (no standalone tab). For `chrome.*` APIs (bookmarks, storage, `runtime.sendMessage`, `getLogHistory`), drive `popup/popup.html`; it can be selected even when it is not in `list_pages`.
- **Gotcha:** Chrome's bookmarks side panel does not refresh after the extension moves bookmarks. Trust the `chrome.bookmarks` API or `chrome://bookmarks`, not the panel.

### Firefox

Two ways to drive Firefox:

- **Way 1, firefox-devtools MCP:** `npm run build:firefox` → `install_extension` (type `path`, value `dist/firefox`) → UUID from `list_extensions` → `new_page` `moz-extension://<UUID>/popup/popup.html` → `evaluate_script`.
  - `install_extension` over an already installed extension with the same id restarts Firefox with a clean profile: the extension, its storage and the bookmarks are gone. Install again and restore the state.
  - `select_page` or `close_page` on a privileged page can crash the MCP session.
- **Way 2, when the MCP fails:** a Selenium WebDriver script in Node that drives a Firefox with a visible window (not headless). No script is shipped; write one for the run. What it needs: "Prerequisites" in [tooling.md](tooling.md#prerequisites). Start geckodriver with the flag `--allow-system-access` and the environment variable `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1`: without both, Firefox refuses navigation to `moz-extension://` pages. Pin the extension UUID with the pref `extensions.webextensions.uuids`, then install the build with `driver.installAddon(<zip of dist/firefox>, true)`. Enter the test token in `options/options.html`; run scripts in a second tab with `popup/popup.html`. The profile is temporary: to stop the run, kill only the process whose command line contains `rust_mozprofile`.
- Both ways: for Raindrop API proofs, `fetch` from the extension page with the token read from `browser.storage.local` inside the page. Root folder ids: `toolbar_____`, `menu________`, `unfiled_____`, `mobile______`.

---

## 0. CORE: two-way sync parity (always run first)

The baseline. After any change, confirm both sides still mirror and nothing drops.

- [ ] **Bookmark push:** create a bookmark in a mapped browser folder → after sync it is a raindrop in the mapped collection (`removed:false`), linked (one BookmarkLink, one raindrop, no duplicate).
- [ ] **Bookmark pull:** create a raindrop in the mapped collection via the API → after sync it is a bookmark in the mapped folder (no duplicate).
- [ ] **Bookmark delete both ways:** delete in the browser → raindrop goes to Trash (`collection -99`); delete a raindrop via the API → the bookmark is removed in the browser.
- [ ] **Folder push (nested):** create a subfolder inside a mapped folder → a child collection is created under the parent collection, plus a child mapping (depth+1); repeat for 2–3 levels.
- [ ] **Folder pull (nested):** create a child collection under a mapped collection via the API → the subfolder appears in the browser, plus a child mapping.
- [ ] **Folder delete both ways (cascade; deletion model: `.agents/docs/sync-architecture.md` → "State model"):** delete a nested browser folder → the child collection is gone and not resurrected; delete a collection via the API → the browser folder is removed.
- [ ] **Folder rename both ways (three-way):** rename a mapped browser folder → the collection is renamed to match (same `_id`, raindrops intact); rename a collection via the API → the browser folder follows; rename both before a sync → Raindrop wins (the browser folder takes the collection's name, the server is not overwritten). Case- or whitespace-only drift is not a rename.
- [ ] **Delete-vs-edit resurrect:** delete a linked bookmark in the browser and edit the same raindrop via the API before the next sync → the bookmark comes back with the Raindrop title (Raindrop wins the conflict), nothing is deleted in Raindrop.
- [ ] **Structure parity:** after the above, the browser tree and the Raindrop collection tree match exactly (same names, same nesting, same bookmark membership). Nothing orphaned, nothing duplicated.
- [ ] **Idempotency / loop extinction:** run sync twice with no changes → the second pass creates, updates and deletes nothing, `errors:[]`. Also: a real-time edit settles after one debounced reconcile (no self-retriggered second pass).

---

## Feature scenarios (add as features land)

### Interrupted Full Resync and concurrent ordering

- [ ] With order sync off, sync a raindrop with a tag and note. Delete its browser bookmark. Run Full Resync and reload the background after bookmark creation, before storage saves the new link. After the lock expires, run Sync Now. Verify the original raindrop ID, tag, note and new bookmark link. Check Trash for the original ID.
- [ ] Enable order sync and sync A, B, C and a mapped subfolder. Move C into the subfolder and make its update fail with HTTP 400. Swap A and B. Run three syncs. Only C reports a failure, and Raindrop shows B, A, C. Restore C's URL and verify that the same ID moves on the next sync.
- [ ] Sync three sibling folders. Reverse them in the browser and change their order in Raindrop after the first read, before the write check. Verify that sync reports the conflict, skips the writes and pulls the remote order on the next pass. Repeat with the first request already in flight and verify that a detectable conflict stops further writes.
- [ ] Sync A, B, C. Append N in the browser. Pause the first order PUT and set Raindrop to B, N, A, C. Release the request and sync again. Verify that B remains first on both sides and no stale retry moves it back. Repeat with a failed verification read and a background restart.

### Disconnect = blank slate

What Disconnect resets: `.agents/docs/sync-architecture.md` → "State model".

- [ ] Snapshot extension storage (`storage.local`) first.
- [ ] With a live mapping (B1→R1) and a token: click **Disconnect** (two-click confirm).
- [ ] Extension storage (`storage.local`) has no `api_token`, `folder_mappings`, `bookmark_links`; `sync_settings` gone or defaults; no `reconcile_lock` / `sync_stats`.
- [ ] Options UI: Current Mappings empty ("No mappings configured"); Enable Sync toggle **off and disabled**; no "read-only" phantom row.
- [ ] **Data untouched:** browser folders still exist; Raindrop collections still exist via the API.
- [ ] Reconnect (paste the token) → Current Mappings still empty (the phantom mapping does not return).
- [ ] **Reconnect-revive:** after Disconnect and reconnect, add a mapping and turn **Enable Sync** on → the `raindrop-sync-interval` alarm is present and a bookmark created in the mapped folder fires the listener and a reconcile. `saveApiToken` or `addFolderMapping` alone arms nothing, by design: the toggle is the one required path.
- [ ] Restore storage from the snapshot.

### Move a bookmark into a not-yet-mapped subfolder (the raindrop moves and keeps its `_id`)

- [ ] Mapped B1↔R1 with a bookmark X (note its raindrop `_id`).
- [ ] Create a new subfolder B2 inside B1 (leave it unmapped), then move X into B2.
- [ ] Sync → X's raindrop is now in B2's child collection with the **same `_id`** (not delete and recreate); tags and notes preserved; no duplicate raindrop; BookmarkLink re-pointed to the child mapping.
- [ ] Control: move a bookmark out to a truly unsynced folder → its raindrop is deleted (Trash).

### XB: cross-browser two-device sync (Chrome ↔ Firefox via one shared collection)

The real multi-device model: neither browser syncs the other directly; Raindrop is the hub (`.agents/docs/sync-architecture.md` → "State model"). Both browsers map a local folder to the **same Raindrop collection**, so both must use a token of the same Raindrop account (the same test token works in both); only then is a collection `_id` shared. Needs both MCP servers live (`chrome-ext` and `firefox-devtools`, see "How to run"). Disable auto-sync in both (`updateSettings {enabled:false}`) so data moves only on a manual `triggerSync`; this models "create → press Sync → switch browser → press Sync". Touch only a dedicated empty `AITEST_` collection and fresh test folders; verify the hub via the API between every step.

- [ ] **Create in A → B pulls:** create a link and a nested folder (with a bookmark) in browser A's mapped folder → Sync A → the hub has the raindrop and the child collection (no duplicate) → Sync B → B's folder mirrors it, B gets a child mapping; **the hub is unchanged after B's pull** (adopt-by-URL / URL dedup means B does not push again, so no duplicate raindrop or collection).
- [ ] **Create in B → A pulls:** reverse direction, same checks. After both: tree A = tree B = hub exactly.
- [ ] **Delete in A → B removes:** delete the link and the folder in A → Sync A → raindrop to Trash (-99), child collection gone from the hub → Sync B → removed from B, orphan mapping dropped, nothing resurrected.
- [ ] **Delete in B → A removes:** reverse. End state: hub empty, both folders empty, mappings back to the root.
- [ ] **Idempotency:** a final Sync in both = 0/0/0, `errors:[]`.

### No mapping, no sync

- [ ] With 0 mappings: Enable Sync toggle off and disabled; Sync Interval and all Actions (Sync Now / Full Resync / Clear Errors) disabled; Add Mapping stays enabled; Debug Mode free.
- [ ] Backend guard: `sendMessage` `updateSettings {enabled:true}` at 0 mappings → `sync_settings.enabled` stays false. `init()` normalizes a stale `enabled=true` to false.
- [ ] Add a mapping → sync controls enable, the toggle can be turned on.
- [ ] Remove the last mapping → `enabled` forced to false and the `raindrop-sync-interval` alarm cleared.
- [ ] Popup: sync toggle disabled and off when `mappingsCount === 0`.

---

## Change → re-test map (regression guard)

When you touch the left, re-run the right. CORE (§0) is implied for anything in `syncManager` / `reconcile` / `bookmarkListeners`.

| If you change…                                                  | Re-test                                                                                                                                                                               |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `reconcile.ts` (decision tables)                                | §0 CORE in full: every direction (push/pull/delete both ways/rename/resurrect/union) exercises a decision-table row                                                                   |
| `syncManager.ts` `reconcileAllMappings` / `reconcileFolderTree` | §0 CORE in full and [Interrupted Full Resync and concurrent ordering](#interrupted-full-resync-and-concurrent-ordering)                                                               |
| `bookmarkListeners.ts` (events → debounce)                      | §0 push/delete/rename paths + "Move a bookmark into a not-yet-mapped subfolder"; burst (add 3 fast → one pass); disable/disconnect during the debounce window → no post-teardown pass |
| disconnect / `logout` / `resetLocalState`                       | "Disconnect = blank slate" + reconnect + §0 after reconnect                                                                                                                           |
| `options.ts` / options UI                                       | connect/disconnect gating, mappings render, settings toggles, add/remove mapping                                                                                                      |
| `raindropApi.ts` (endpoints / rate limit / auth)                | §0 CORE + token 401 auto-clear; a security review of the diff (token handling, auth, endpoints)                                                                                       |
| hashing / `normalizeUrl` (`utils/hash`)                         | §0 idempotency (no false updates) + dedup (same URL, different id)                                                                                                                    |
| storage keys / types                                            | "Disconnect = blank slate" (all keys cleared) + §0                                                                                                                                    |
