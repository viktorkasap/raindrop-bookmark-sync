# Testing and feedback tooling

The project's test layers and feedback loops: what each one needs on the machine, what it checks, and where its rules live. The development flow itself (which skill, in which order) is not here: see `AGENTS.md` → "Development flow".

## Prerequisites

- **Node.js 22 and npm:** every layer; see `AGENTS.md` → "Commands".
- **`python3`:** the typecheck hook (see "Feedback loops") reads the edited file's path with it; without `python3` the hook silently does nothing. `raindrop.sh` also parses API responses with it.
- **`curl`:** `raindrop.sh` calls the Raindrop API with it.
- **Google Chrome and Firefox, installed:** live E2E runs; the MCP servers in `.mcp.json` start them.
- **`npx` and network access:** only for live runs through the MCP servers; `.mcp.json` starts each one with `npx -y <package>@latest`, which fetches the package.
- **The `selenium-webdriver` npm package and the `geckodriver` binary:** only for Firefox "Way 2" in [test-scenarios.md](test-scenarios.md#firefox).
- **A build of the code under test** before a live run: `npm run build:chrome` (`dist/chrome`) and `npm run build:firefox` (`dist/firefox`).
- **A Raindrop test token** in `.env`: the integration script and live runs; see "Test token".

## Test token

Get a test token as in step 1 of "Setup" in [README.md](../README.md#setup). Create `.env` in the project root as a copy of [`.env.example`](../.env.example) and put the token in `RAINDROP_TEST_TOKEN`; `.env` is gitignored. Which collections a test may touch: "Test data" under "How to run" in [test-scenarios.md](test-scenarios.md#how-to-run).

## Test layers

- **Unit: Vitest, test-first** (`src/**/*.test.ts`). The rules (the `tdd` and `writing-tests` skills, no network, the golden tests in `src/utils/hash.test.ts`) are in `AGENTS.md` → "Development flow" and `.agents/skills/writing-tests/SKILL.md`.
- **Integration: `.agents/skills/writing-tests/scripts/raindrop.sh`** (`tree` / `seed` / `clean`). Seeds, inspects and cleans a nested `AITEST_*` collection tree through the real Raindrop API (`RAINDROP_TEST_TOKEN`, see "Test token"), to verify the Raindrop side after a sync. The `AITEST_` prefix keeps it away from real collections.
- **Live E2E:** Chrome and Firefox, driven by the agent through the MCP servers in `.mcp.json` (`chrome-ext`, `firefox-devtools`), on a build of the code under test. The scenarios, how to drive each browser, and the "change → re-test" map are in [test-scenarios.md](test-scenarios.md). Run its §0 CORE first, always; before finishing a code change, check its map for what to re-test. Add a scenario there whenever a feature lands. A result in one browser does not replace a run in the other.

## Feedback loops

- **Typecheck:** the Claude Code PostToolUse hook `.agents/hooks/typecheck.sh` (wired in `.claude/settings.json`) runs `npm run typecheck` (`tsc --noEmit`) after every `.ts` edit; fix reported errors before continuing. It needs `node_modules` and skips when they are absent. During a multi-file change, transient errors are expected until the related edits are done. By hand: `npm run typecheck`, or `npm run check` for all CI checks.
- **`web-ext lint`** (`npm run lint`): Mozilla's WebExtension linter for manifest validity, deprecated or forbidden APIs, and packaging issues. Needs a build first (`npm run build:firefox`).
- **`.agents/skills/writing-tests/review-checklist.md`:** this project's bug classes, for a reviewer to check a diff against.
