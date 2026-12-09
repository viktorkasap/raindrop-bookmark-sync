# Bug-hunt checklist (this extension)

Automated bug-hunt review: diff-focused, **fresh eyes**, hunting concrete defects — not style, not architecture. Feed this list to the reviewer (the `code-review` skill in `.agents/skills/code-review/`, as one of its standards sources) so it knows *this* project's failure modes. Run it on the diff with the mindset "where does this break?", not "does this look fine?". Where a check depends on how the code is meant to work, the linked guide holds that fact; read it rather than relying on this list.

## How to run it (for an independent review)
- For non-trivial sync changes, review with **fresh context**: run the `code-review` skill scoped to the diff (it runs its reviews in fresh-context sub-agents) — not a same-context "looks good to me".
- Ask for: defect + why it triggers + suggested fix. Ignore style nits.

## Project-specific bug classes

### Sync loop prevention (highest risk)
Every defense and its limitation: [loop-prevention.md](../../docs/loop-prevention.md).
- Does every new or changed bookmark/raindrop write run inside a `setSyncing` envelope, its own or its caller's? (Which functions open one: the `setSyncing` defense in loop-prevention.md.)
- Do changed event handlers still bail on `isSyncInProgress()`?
- Can a bookmark created *by pull* come back as "new" on the next pass and create a duplicate? Check the link by `firefoxId` AND the URL-level dedup (the "URL-level dedup" defense in loop-prevention.md).
- Does a new code path that creates bookmarks during pull keep its URLs visible to that dedup, so the next pass doesn't see them as "new"?

### Idempotency (re-run safety)
- Does running a sync pass twice (and the periodic pull) create **zero** duplicate folders / collections / bookmarks / links? Why a re-run should compute nothing: "Baseline idempotency" in [loop-prevention.md](../../docs/loop-prevention.md).
- Before creating a collection: lookup by name within parent (case-insensitive, trimmed) in the cache. Before creating a link: check existing links.

### Data-loss guards (deletions)
- **Never delete on a possibly-incomplete fetch.** Can a failed, empty or partial read (a transient error in `getAllRaindropsInCollection`, a browser folder read) leave a linked side missing from the snapshot, so `decideBookmarkAction` returns `delete-in-browser` or `delete-in-raindrop` and mass-deletes bookmarks? Does every new or changed read keep the unavailable-mapping guard, so "missing" means "deleted" only after the read succeeded? How the guard works: "Reconcile flow" in [sync-architecture.md](../../docs/sync-architecture.md#reconcile-flow).
- Does every folder/collection deletion path have a fail-closed guard, so a failed or partial read is never treated as "deleted"? How deletion propagates and cascades: "State model" in [sync-architecture.md](../../docs/sync-architecture.md#state-model).

### Chrome (MV3) vs Firefox (MV2)
- Folder detection must not rely on `node.type === 'folder'` alone — in Chrome `type` is often undefined. Use `!node.url` (the `isFolderNode` helper).
- Does the change still hold if the service worker dies mid-operation: listeners registered at the top level, the message handler returning its Promise, cross-restart state kept in storage rather than in memory? The constraints and their limits: [mv3-service-worker.md](../../docs/mv3-service-worker.md).

### Async / storage correctness
- No missing `await`, especially on storage writes.
- No raw read-modify-write on `browser.storage.local` for managed keys — use the `storage.ts` helpers. Does the change assume a helper is atomic? Which writes the lock serializes: "Storage" in [sync-architecture.md](../../docs/sync-architecture.md#storage).

### Raindrop API
- Does every new call go through `apiRequest` in the API client, and use its bulk helpers rather than a loop of single calls? The client, rate limiting and retries: [raindrop-api.md](../../docs/raindrop-api.md). Bulk create chunked ≤ 100 items.
- URL guards: `isValidSyncUrl` filters internal URLs; `normalizeUrl` is wrapped in try/catch (invalid URLs throw).

### Batch robustness
- Per-item `try/catch` so one failure doesn't abort the whole batch; failures pushed to `result.errors`.
- Recursion depth-capped (`MAX_SYNC_DEPTH`).
