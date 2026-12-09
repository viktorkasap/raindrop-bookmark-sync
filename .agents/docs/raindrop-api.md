# Raindrop API client

How the extension talks to `api.raindrop.io`: the HTTP client, rate limiting, retries, token handling, and the helpers to call. The sync logic that uses the client is not here; it is in [sync-architecture.md](sync-architecture.md).

`raindropApi.ts` is the only file that talks to `api.raindrop.io`. HTTP goes through a module-level [`ky`](https://github.com/sindresorhus/ky) instance that handles 429 + `Retry-After`, 5xx exponential backoff and network-error retry (max 3, `Retry-After` capped at 120 s); a custom `RateLimiter` (120 req/min sliding window) runs as a `beforeRequest` hook. The token is fetched in `apiRequest` **before** the ky call (so a missing token fails fast rather than being retried), and 401 auto-clears the token. Auth is a Raindrop **Test Token** (not OAuth) stored in local storage. Use its bulk helpers (`createRaindrops`, `getAllRaindropsInCollection`) rather than looping single calls.
