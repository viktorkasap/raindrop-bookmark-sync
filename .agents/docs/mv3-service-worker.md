# MV3 service-worker constraints

Constraints that Chrome's MV3 background service worker puts on the background code, and the known limitations of the current safeguards. Firefox runs a persistent MV2 background page; build and manifest differences are in [build-system.md](build-system.md).

Chrome kills the background service worker when idle, so:

- Bookmark, message, and alarm listeners are registered at the **top level** of `index.ts` (module load), and `initialize()` is called there — listeners added only inside an async callback could be lost on SW restart.
- Keep periodic work on the **`raindrop-sync-interval` alarm**, rather than `setInterval`. The one-shot debounce timer can be lost on worker termination; later periodic reconciles re-read both sides to catch up while auto-sync remains enabled.
- Keep returning the message handler's Promise so `webextension-polyfill` can deliver the asynchronous response. The alarm listener also returns a Promise, but Chrome's `alarms.onAlarm` does not use that return value as a keep-alive mechanism. **Do not assume an entire reconcile is guaranteed to finish before worker termination.**
- `reconcile_lock` is a best-effort timestamp guard stored directly by `syncManager.ts` in `storage.local`, so it survives worker restarts and expires after five minutes. **Current limitations:** acquisition uses separate reads/writes rather than an atomic operation, and the timestamp is not renewed. Concurrent callers can both acquire it, or a long-running pass can outlive it; it does not guarantee exclusive execution.
- Alarm creation checks for an existing alarm first, to avoid resetting the timer on every SW wake-up.
