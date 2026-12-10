Entry instructions for AI agents working with code in this repository. It holds only what every session needs before choosing its task, plus critical boundaries and links to task-specific guides; architecture detail and narrower constraints live in the guides under `.agents/docs/`; test and review procedures and the skill configuration live under `docs/`.

## What this is

A WebExtension that does two-way bookmark sync between the browser (Firefox MV2 / Chrome MV3) and [Raindrop.io](https://raindrop.io). TypeScript, bundled with webpack; Vitest tests live in `src/**/*.test.ts`. Cross-browser support is achieved with `webextension-polyfill` (how to use it: "Conventions" below).

## Branching workflow

Integration-branch model (simplified git-flow):

- `main` — release branch. Always stable. Only receives merges from `develop`, **squashed**, after the extension is tested in a browser. Store builds are cut from here.
- `develop` — integration branch. Feature branches merge here (regular merge, history preserved) and are tested together.
- `feature/NNN-name` — one per task, branched from `develop`, named after the task it implements (`NNN` is the GitHub issue number). Merged into `develop` through a pull request, then deleted.

Per-task flow: `git switch develop` → `git switch -c feature/NNN-name` → work → pull request into `develop` → the maintainer merges it ("Who approves" in [CONTRIBUTING.md](CONTRIBUTING.md)) → test in browser → (when `develop` is stable) squash-merge `develop` into `main`. Never commit directly to `main`. Commit/push only when the user asks.

## Development flow

All development work in this project goes through Matt Pocock's skills. Skills live in `.agents/skills/`, where Codex and other agents read them; `.claude/skills` is a symlink to that folder, so Claude Code sees the same set. Install and update them with the skills.sh CLI (`npx skills@latest update`); `skills-lock.json` records the installed versions. Call skills by their plain names (`ask-matt`, `tdd`, …), with no plugin prefix.

- Before choosing a step, read `.agents/skills/ask-matt/SKILL.md`: it is the map of the flows and says which skill fits the situation. Before stating what a skill does or skipping a step, read that skill's `SKILL.md`.
- Follow the chosen skill as written. Do not add, drop, or reorder steps on your own; when a skill leaves a choice open, ask the user.
- Issues and specs live in GitHub Issues; [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md) tells the skills how to use it.
- Unit tests are written test-first with the `tdd` skill. Before writing or editing any `*.test.ts`, read the project skill `writing-tests` (Vitest specifics, mocking `webextension-polyfill`/`raindropApi` at the boundary, this repo's bug classes). Never hit the network in a unit test.

## Commands

Use Node.js 22: it is pinned in `.nvmrc`, which CI reads, and `package.json` `engines` requires `>=22`.

```bash
npm install                  # Install dependencies
npm run watch:firefox        # Dev build + rebuild on change (also watch:chrome)
npm run build:firefox        # Production build → dist/firefox (also build:chrome, build:all)
npm run start:firefox        # Launch browser with the built extension via web-ext (also start:chrome)
npm run lint                 # web-ext lint against dist/firefox (build first)
npm test                     # Run Vitest tests once (also test:watch)
npm run typecheck            # Typecheck with tsc --noEmit
npm run check                # All CI checks: typecheck, tests, both builds, lint
npm run package:all          # Build + package both browsers for store submission (also package:firefox, package:chrome)
```

Run `npm test` for the Vitest suite (`vitest.config.ts` uses a Node environment). `npm run typecheck` runs `tsc --noEmit`; webpack builds also surface type errors through `ts-loader`. After changing code, run `npm run build:firefox` (or `:chrome`) to verify it compiles. `npm run check` runs the same checks in the same order as CI (`.github/workflows/ci.yml` calls it). `lint` requires `dist/firefox` to already exist.

`npm install` sets up a Husky pre-commit hook (`.husky/pre-commit`, through the `prepare` script). On each commit it runs lint-staged, which applies Prettier (`.prettierrc`) to the staged files only (`.lintstagedrc`), then `npm run typecheck` and `npm run test`.

## Conventions

- Import `browser` from `webextension-polyfill`; the webpack `ProvidePlugin` also injects it globally. Never use `chrome.*`.
- Use `logger` (`src/utils/logger.ts`) for new logging. Only `logger.debug` is gated by `debugMode`; `info`, `warn`, and `error` always log and enter the in-memory history exposed via `getLogHistory`.
- IDs via `generateId()` (nanoid). `tsconfig` is `strict`.

## Critical boundaries

- **Text on GitHub:** whatever is posted on GitHub is public. Before publishing or editing any text there on the user's behalf (issue, pull request, comment or review), write it by "Text on GitHub" and "Security vulnerabilities" in [CONTRIBUTING.md](CONTRIBUTING.md), show the user the draft, and publish only after the user says yes.
- **English in public:** everything an agent writes into this repository or onto GitHub (code, code comments, documents, commit messages, issues, pull requests, comments, reviews) is in English, whatever language the chat uses (maintainer's decision 2026-12-09).
- **One source of truth:** one instruction or fact lives in one document. When you write or edit documentation or instructions, link to that document, or to the part of it you need, and never duplicate it.
- **Loop prevention:** all loop-prevention defenses must be preserved when editing sync code. The defenses and their limitations are in [loop-prevention.md](.agents/docs/loop-prevention.md).

## Task guides

Read the guide before the action named in its condition.

- [.agents/docs/sync-architecture.md](.agents/docs/sync-architecture.md) — read before changing or reasoning about sync behaviour in `src/background/` (reconcile, folder tree, Full Resync, deletion, mappings, Disconnect) or storage, or before adding a UI → background message action. Gives the reconcile flow, the state model, and the storage rules.
- [.agents/docs/raindrop-api.md](.agents/docs/raindrop-api.md) — read before changing or calling the Raindrop API client (`src/background/raindropApi.ts`) or anything that talks to `api.raindrop.io`. Gives the HTTP client, rate limiting, retries, token handling, and the bulk helpers to use.
- [.agents/docs/loop-prevention.md](.agents/docs/loop-prevention.md) — read before changing anything that writes bookmarks or raindrops, the bookmark listeners or their debounce, reconcile decisions, hashing/URL normalization, or listener teardown on disable/disconnect. Gives every loop-prevention defense and its current limitation.
- [.agents/docs/mv3-service-worker.md](.agents/docs/mv3-service-worker.md) — read before changing the background entry point (`src/background/index.ts`), listener or alarm registration, timers, async message/alarm handlers, or `reconcile_lock`. Gives the Chrome MV3 service-worker constraints and their limitations.
- [.agents/docs/build-system.md](.agents/docs/build-system.md) — read before changing `webpack.config.js`, the manifests, entry points or copied assets, or before loading the extension into a browser by hand. Gives how the build works per browser and where the manual loading steps are.
- [docs/tooling.md](docs/tooling.md) — read before writing or running tests of any layer. Gives the prerequisites, the test token setup, the unit, integration and live test layers, where each one's rules live, and the feedback loops (typecheck hook, `web-ext lint`, review checklist).
- [docs/test-scenarios.md](docs/test-scenarios.md) — read before a live run in Chrome or Firefox, and before finishing any code change. Gives how to drive each browser, the §0 CORE and feature scenarios, and the "change → re-test" map.
- [docs/pr-review.md](docs/pr-review.md) — read before reviewing or verifying a pull request. Gives the order of checks, their boundaries, and the report format.
- [CONTRIBUTING.md](CONTRIBUTING.md) — read before writing anything on GitHub, filing a task or defect, or merging a pull request. Gives how public text is written, what becomes an issue, where vulnerabilities go, the path from issue to release, and who approves.
- [docs/agents/](docs/agents/) — read before a skill publishes to or reads the issue tracker, applies a triage label, or reads domain docs (glossary, ADRs). Gives the tracker commands ([issue-tracker.md](docs/agents/issue-tracker.md)), the triage label strings ([triage-labels.md](docs/agents/triage-labels.md)) and the domain-docs layout ([domain.md](docs/agents/domain.md)).
