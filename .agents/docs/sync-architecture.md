# Sync architecture and state model

How the sync engine in `src/background/` is organized: the reconcile flow, the state it keeps, and the storage and Raindrop API layers. Loop-prevention defenses and MV3 service-worker constraints are not here; they have their own guides, linked below.

## Reconcile flow

Sync logic lives in `src/background/`, with shared pure helpers in `src/utils/`. The popup and options pages send actions to the background via `browser.runtime.sendMessage`; the options page also listens for storage/bookmark changes to refresh its UI. The single message switch in `src/background/index.ts:handleMessage` handles UI actions. To add an action, add a `case` there and call it from the UI; `src/types/messages.ts` defines the request/response shapes but does not enumerate action strings (`action: string`).

Both directions flow through **one three-way reconcile** (`syncManager.ts:reconcileAllMappings`), with two automatic triggers in addition to manual sync:

- **Real-time:** `bookmarkListeners.ts` listens to `bookmarks.onCreated/onRemoved/onChanged/onMoved`. Each handler runs cheap relevance guards and, if relevant, arms an 800 ms trailing-debounce timer (`scheduleReconcile`) that dynamically `import('./syncManager')` and calls `reconcileAllMappings()`. The trigger passes **no event payload to reconcile** — reconcile re-derives everything from the diff. A burst (bulk import, multi-drag) collapses into one pass.
- **Periodic:** the `raindrop-sync-interval` alarm (configurable 1–60 min) calls the same `reconcileAllMappings()`, catching up either direction — including anything a real-time trigger missed (e.g. the MV3 SW died before the debounce fired).

**`reconcileAllMappings` is the core.** For every `BookmarkLink` (the baseline) it compares the browser side and the Raindrop side against the last-synced `contentHash`/`mappingId` and derives a direction via the pure decision module `reconcile.ts` (`decideBookmarkAction`): push / pull / delete-in-raindrop / delete-in-browser / drop-link; both-changed → Raindrop wins. Bookmarks without a baseline enter union phases that create/adopt by URL rather than delete.

Folder structure is handled separately: deletion propagation runs before `reconcileFolderTree`, which mirrors nested folders/collections up to `MAX_SYNC_DEPTH`. `syncFolderWithChildren` is a wrapper around that tree walk. **Current limitation:** `decideRenameAction` is applied to mapped child collections during the walk, not to the root folder/collection pair itself.

`performFullResync` clears bookmark links and calls the global reconcile to rebuild them by union. **This is not a non-destructive mode:** existing folder mappings remain, and folder/collection deletion propagation still runs and can cascade to their contents.

Existing message cases often use `await import('./storage')`; this does not defer the module's initial loading because `index.ts` and `syncManager.ts` also import it statically. The dynamic `import('./syncManager')` in `bookmarkListeners.ts` serves a different purpose: breaking the static module cycle.

## State model

`BookmarkLink` (in storage) is the join record tying a `firefoxId` ↔ a `raindropId`, with the last-synced `contentHash` and `mappingId`. Sync is fundamentally "reconcile browser bookmarks, raindrops, and the link table." A `FolderMapping` pairs one browser folder with one Raindrop collection. **Raindrop.io is the source of truth** on conflict.

Deleting a bookmark or folder on either side deletes it on the other side, a folder together with its contents. Removing a mapping (`removeFolderMapping`, which also drops its child mappings and their links) only stops syncing; it deletes no bookmarks or raindrops. Disconnect (`resetLocalState`) clears the extension's whole `storage.local`; browser folders and Raindrop collections stay. Several browsers sync with each other only through Raindrop: each keeps its own mappings and links, and they share data by mapping a folder to the same collection `_id`.

## Storage

`storage.ts` wraps `browser.storage.local`; its `StorageLock` (using `async-mutex`'s `runExclusive`) serializes bookmark-link mutations and `resetLocalState()`, not every storage write. Use its exported helpers for extension-owned settings, mappings, links, stats, errors, and tokens. `syncManager.ts` accesses `storage.local` directly for the transient `reconcile_lock`. Keys/types/defaults are in `src/types/storage.ts`.

## Raindrop API client

`raindropApi.ts` is the only file that talks to `api.raindrop.io`. HTTP goes through a module-level [`ky`](https://github.com/sindresorhus/ky) instance that handles 429 + `Retry-After`, 5xx exponential backoff and network-error retry (max 3, `Retry-After` capped at 120 s); a custom `RateLimiter` (120 req/min sliding window) runs as a `beforeRequest` hook. The token is fetched in `apiRequest` **before** the ky call (so a missing token fails fast rather than being retried), and 401 auto-clears the token. Auth is a Raindrop **Test Token** (not OAuth) stored in local storage. Use its bulk helpers (`createRaindrops`, `getAllRaindropsInCollection`) rather than looping single calls.

## Related guides

- Before changing anything that writes bookmarks or raindrops, the listeners, reconcile decisions or hashing: [loop-prevention.md](loop-prevention.md).
- Before changing the background entry point, alarms, timers or `reconcile_lock`: [mv3-service-worker.md](mv3-service-worker.md).
