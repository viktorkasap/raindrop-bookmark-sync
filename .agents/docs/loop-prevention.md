# Loop prevention

The defenses that stop sync writes from re-triggering sync — the central design problem of this extension — and their known limitations. The reconcile flow and state model they protect are not here.

Sync writes bookmarks, which fire bookmark events, which would trigger more reconciles — an infinite loop. The requirement to preserve every defense below when editing sync code is a critical boundary stated in [AGENTS.md](../../AGENTS.md) → "Critical boundaries". Defenses:

- `setSyncing(true/false)` in `bookmarkListeners.ts` maintains a **depth counter** (`syncDepth`, not a boolean — handles concurrent syncs). All event handlers bail early when `isSyncInProgress()`. `reconcileAllMappings` wraps its body in `setSyncing(true)` … `finally setSyncing(false)`.
- **Baseline idempotency**: reconcile decisions compare each side to the `BookmarkLink` baseline, so once a pass has written both sides and updated the baseline, a re-run computes `none` for everything — a self-triggered event finds nothing to do.
- **Content hashing** (`utils/hash.ts`): `computeBookmarkHash`/`computeRaindropHash` over normalized-URL + title. Changes are skipped when the hash is unchanged. `normalizeUrl` strips tracking params, sorts query params, lowercases host — so trivially different URLs match.
- **URL-level dedup** in reconcile's union phases: an unlinked raindrop whose normalized URL is already linked under any mapping is skipped, and browser-only bookmarks are adopted by URL before creating a new raindrop. This stops the create→event→duplicate-raindrop feedback loop.
- **Teardown cancels pending timers**: `unregisterBookmarkListeners()` removes listeners and clears an armed `scheduleReconcile` timer. Preserve this cleanup on disable/disconnect. **Current limitation:** it does not cancel or await a running reconcile, and an already-running event handler can still schedule work after teardown. Disconnect resets storage without waiting for these operations, so later writes remain possible. `reconcileAllMappings` has **no** `enabled` gate by design — automatic triggers check the toggle, while manual Sync Now deliberately bypasses it.
