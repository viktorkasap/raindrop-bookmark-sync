# Pull request review procedure

The order of checks when a pull request is reviewed or verified: what to check, in which order, and how to report. Bug classes and live scenarios are not repeated here; this document links to them.

## Getting started

The procedure uses the GitHub CLI `gh`: it must be installed and signed in (`gh auth status` shows a signed-in account).

1. Read the PR: `gh pr view <N> --json title,body,headRefOid,baseRefName,commits,files,statusCheckRollup,comments,reviews,mergeable`.
2. Write down the PR head SHA. Every result applies only to that SHA.

## Boundaries

- A review only reads and checks. Do not edit code, write in the PR, merge, or commit unless the maintainer explicitly asks for that action.
- Test data, the token and cleanup follow "How to run" in [test-scenarios.md](test-scenarios.md): touch only `AITEST_` collections and your own test folders.
- Do not trim the set of checks. A trimmed set lets bugs through.
- A new commit in the PR reopens every check: checks of the previous commit prove nothing about the new one. Do not recommend merging while any check is open for the current head. Before any merge recommendation, match every step below against the current head SHA; run an open step, or name it in the report as a gap.
- A report from a helper agent or tool is not proof. Recheck a doubtful or important conclusion against the code or the command output.

## Order of checks

Steps go from cheap to expensive. A failed step is a finding and the review continues; stop only when the next step is impossible (for example, the build does not build).

### 1. Build what will land in the branch

Check the PR head merged with the target branch, not the PR head alone.

- If the head commit is not in the local repository, fetch it first: `git fetch origin pull/<N>/head`.
- Use a separate worktree and leave the main checkout alone: `git worktree add --detach .tmp/pr<N>-test <SHA>`, then inside it `git merge --no-commit --no-ff origin/<target branch>`.
- A new worktree has no `node_modules`: run `npm ci` inside it before step 2.
- A merge conflict is a finding; then check the PR head as it is and say so in the report.

### 2. Mechanical checks on the merged code

`npm run check` runs `npm run typecheck` → `npm test` → `npm run build:firefox` → `npm run build:chrome` → `npm run lint`, as CI does. To see every failure, not only the first, run the remaining commands one by one after a failure.

Sufficient: every command finishes without errors. Put the test count in the report.

### 3. Change analysis

Run it with a fresh context. Input: the diff (`git diff origin/<target branch>...<SHA>`), `AGENTS.md`, the architecture and constraint guides in `.agents/docs/`, and `.agents/skills/writing-tests/review-checklist.md`. Which guides apply to the changed files is said in "Task guides" in `AGENTS.md`; do not copy the guides' content into a task brief. Four results are needed:

1. **Impact map.** Every changed function and every path that depends on it indirectly: message handlers in `src/background/index.ts`, `storage.ts` helpers, the first sync when a mapping is added, Full Resync, mapping removal, Disconnect, the popup, the options page.
2. **Behaviour without the new feature.** What changed for a user who turned nothing on: defaults, upgrade from an older version (the new key is missing in storage), code that now always runs.
3. **Bug search** against `.agents/skills/writing-tests/review-checklist.md` and the PR's own logic. Where possible, prove by running: a temporary test or fuzz in the worktree, removed afterwards.
4. **Quality of the PR's tests.** Do the new tests fail without the change? Do the mocks encode the author's assumptions about an external API?

Each finding gets two labels:

- **Confidence:** "confirmed" (by a run or an unambiguous code path) or "assumption".
- **Origin:** "new in the PR", "pre-existing", or "pre-existing, made worse by the PR".

### 4. External assumptions

If the PR relies on Raindrop API or browser API behaviour that is not documented, or that the tests cover only with mocks, check it with real requests on `AITEST_` collections.

Sufficient: each assumption has a request and a response that confirm or refute it.

### 5. Test case list

Build it from steps 3–4 before the live runs, as one file in `.tmp/`, shared by both browsers. Groups, in this order:

1. **Default state and upgrade.** The new feature is off or missing from storage: nothing changes, no errors.
2. **Core regression.** What to re-check: the "Change → re-test map" in [test-scenarios.md](test-scenarios.md). When `syncManager.ts`, `reconcile.ts` or `bookmarkListeners.ts` change: §0 CORE in full.
3. **Main paths of the new feature**, each direction separately: browser → Raindrop and Raindrop → browser.
4. **Conflict:** both sides changed before one sync.
5. **Data limits:** 0, 1, 2 items; more than 50 (second API page); unlinked and special nodes (separators, duplicate URLs, `javascript:`, `place:`); nesting.
6. **Membership change and the new feature in one pass:** add, delete, move between mappings.
7. **Failure and resume:** an interrupted pass, an API error, state left over from a previous pass.
8. **Settings and UI:** on and off, without a connection, without mappings, fast clicks, background failure on save; the value on screen equals the value in storage.
9. **Loops and idempotency:** a repeated sync without changes makes zero writes; with auto-sync on, one action gives one pass and then silence.
10. **Lifecycle:** remove and re-add a mapping, Disconnect and reconnect, Full Resync.
11. **Consoles** of the background, the options page and the popup at the end of the run.
12. **Each finding from step 3** gets its own live case that confirms or refutes it.

Each case has steps, the expected result, and what to read to check it. Always check both sides: `bookmarks.getChildren` and the Raindrop API, not the UI.

### 6. Live runs in Chrome and in Firefox

- Run each browser separately, with the full case list for each (why both browsers: "Live E2E" in [tooling.md](tooling.md)).
- Each run uses its own collection and folder prefix (`AITEST_CH_`, `AITEST_FF_`).
- Confirm that the right build is loaded, by a sign from the PR (for example, a new element on the options page).
- Manual sync, log reading and how to drive each browser: "How to run" in [test-scenarios.md](test-scenarios.md).
- A case that could not be run is "not run", with the exact reason. Reading code does not replace a run. If a run is blocked, remove the blocker and run the same full case list again.
- At the end, delete the run's collections and folders and list what was deleted.

### 7. Cross-browser run

Needed when the PR changes the sync data path. Both browsers map to one test collection: how browsers sync through Raindrop is in "State model" in `.agents/docs/sync-architecture.md`; how to check it is scenario XB in [test-scenarios.md](test-scenarios.md). Check: a change from A reaches B and back, there is no ping-pong (alternating syncs come to zero writes), and the case where the new feature is on in only one browser.

### 8. Report

The verdict first: can the PR be relied on, and what stands in the way. Then:

- **Bugs.** For each: test case, steps, expected, actual, proof (log line, order before and after), which browser, whether it repeats, confidence and origin (labels from step 3).
- **What was checked and works**, by the groups of step 5.
- **What was not checked**, and why.

Findings that exist only in code and are not confirmed live go in a separate list, named as such.

### 9. After the review

- New scenarios that will help with later changes go into "Feature scenarios" and the "Change → re-test map" in [test-scenarios.md](test-scenarios.md).
- Remove the worktree (`git worktree remove .tmp/pr<N>-test`) and the temporary files of the review.
