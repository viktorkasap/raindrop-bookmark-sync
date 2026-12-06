# Bug-hunt checklist (this extension)

Bugbot-style review: diff-focused, **fresh eyes**, hunting concrete defects — not style, not architecture. Feed this list to the reviewer (the `code-review` skill in `.agents/skills/code-review/`, as one of its standards sources) so it knows *this* project's failure modes. Run it on the diff with the mindset "where does this break?", not "does this look fine?".

## How to run it (to get Bugbot-like independence)
- For non-trivial sync changes, review with **fresh context**: run the `code-review` skill scoped to the diff (it runs its reviews in fresh-context sub-agents) — not a same-context "looks good to me".
- Ask for: defect + why it triggers + suggested fix. Ignore style nits.

## Project-specific bug classes

### Sync loop prevention (highest risk)
- Every function that writes bookmarks/raindrops wraps its body in `setSyncing(true)` … `finally setSyncing(false)`.
- Event handlers bail on `isSyncInProgress()`. A bookmark created *by pull* must not re-enqueue a create (check link by `firefoxId` AND by normalized URL).
- New code paths that create bookmarks during pull add the URL to the dedup set so the next pass doesn't see them as "new".

### Idempotency (re-run safety)
- Running a sync pass twice (and the periodic pull) creates **zero** duplicate folders / collections / bookmarks / links.
- Before creating a collection: lookup by name within parent (case-insensitive, trimmed) in the cache. Before creating a link: check existing links.

### Data-loss guards (deletions)
- **Never delete on a possibly-incomplete fetch.** Pull deletes local links whose `raindropId` is absent from the fetched set — if `getAllRaindropsInCollection` returned empty/partial due to a transient API error, this could mass-delete bookmarks. Verify the fetch succeeded before treating "missing" as "deleted".
- Folder/collection deletion propagates both ways and cascades to the contents. Deleting a collection in Raindrop is destructive: flag any deletion path that lacks a fail-closed guard — a failed or partial read must never be treated as "deleted".

### Chrome (MV3) vs Firefox (MV2)
- Folder detection must not rely on `node.type === 'folder'` alone — in Chrome `type` is often undefined. Use `!node.url` (the `isFolderNode` helper).
- Service worker can die mid-operation: top-level listener registration preserved; alarm/message listeners **return the Promise**; storage-based locks (not in-memory) for cross-restart safety.

### Async / storage correctness
- No missing `await`, especially on storage writes (they go through `StorageLock`).
- No raw read-modify-write on `browser.storage.local` for managed keys — use the `storage.ts` helpers (atomic via the lock).

### Raindrop API
- All calls go through `apiRequest` (rate limiter + retry). Bulk create chunked ≤ 100 items.
- URL guards: `isValidSyncUrl` filters internal URLs; `normalizeUrl` is wrapped in try/catch (invalid URLs throw).

### Batch robustness
- Per-item `try/catch` so one failure doesn't abort the whole batch; failures pushed to `result.errors`.
- Recursion depth-capped (`MAX_SYNC_DEPTH`).
