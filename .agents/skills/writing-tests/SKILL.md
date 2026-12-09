---
name: writing-tests
description: PROJECT-SPECIFIC addendum for writing tests in this repo (Vitest + TS, browser-extension). Methodology (RED-GREEN-REFACTOR) comes from the `tdd` skill — this only adds what is specific to THIS codebase. Invoke before writing or editing any *.test.ts.
---

# Writing tests — project addendum (Vitest + TS)

**Methodology lives in the `tdd` skill** (`.agents/skills/tdd/SKILL.md`). Follow its core rule: **no production code without a failing test first** — RED (write one minimal failing test, watch it fail for the right reason) → GREEN (simplest code to pass) → REFACTOR (clean up, stay green). Don't restate it; defer to it.

This file only adds what is specific to *this* repo.

## How TDD maps onto this codebase
- Runner: **Vitest**. `npm run test:watch` while red-greening; `npm test` for a one-shot. Tests are `src/**/*.test.ts` next to their source. Explicit imports: `import { describe, it, expect, vi, beforeEach } from 'vitest'`.
- For a bug fix: write the failing reproduction test first (RED), then fix.

## Mock at the boundary (don't hit the real world)
- `vi.mock('webextension-polyfill', …)` to fake `browser.bookmarks` / `browser.storage`. The background code imports `browser` from this module.
- `vi.mock('./raindropApi', …)` (path relative to the test file; `./storage` is mocked the same way) to return canned collections/raindrops — **never** call the real Raindrop API in a unit test.
- Reconcile debounce (`RECONCILE_DEBOUNCE_MS` in `bookmarkListeners.ts`; how it triggers reconcile: "Reconcile flow" in [sync-architecture.md](../../docs/sync-architecture.md#reconcile-flow)): `vi.useFakeTimers()` + `vi.advanceTimersByTime(...)`.
- `beforeEach(() => vi.clearAllMocks())`; no shared mutable state between tests.

## What to test in THIS repo (the bug-prone logic)
Targets come straight from [`review-checklist.md`](review-checklist.md) in this skill folder. Each failure mode is a test:
- `reconcileFolderTree`: name matching (case-insensitive, trimmed), no duplicate folders/collections/links on re-run (**idempotency**).
- Dedup: same URL via a different raindrop id must not duplicate.
- **Deletion-safety**: an empty/failed API response must NOT trigger mass deletion.
- Chrome folder detection (`isFolderNode` in `src/utils/bookmarkNode.ts`): a node with `type === undefined` but no `url` is still a folder.
- Pure helpers (`normalizeUrl`, hashing): **golden tests** in `src/utils/hash.test.ts` lock the current output. Changing that output changes `contentHash` for existing users, so a change must keep the outputs identical or ship with a resync.

## Anti-patterns (from the TDD skill + project)
- Don't assert on mock internals instead of real behaviour/outputs.
- Don't add test-only methods/exports to the sync code to make it "testable" — test through the real surface.
- Don't write tautological tests that just restate the implementation.
- Don't mock something you don't understand — read the dependency first.

## When unit isn't enough
If a behaviour can't be tested cleanly at unit level (real bookmark+API round-trip), say so and verify via the integration helper [`scripts/raindrop.sh`](scripts/raindrop.sh) in this skill folder (seed/clean an `AITEST_*` tree) or the manual browser test. Never fake a green test.
