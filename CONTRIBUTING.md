# Contributing

How work goes in this project: what is written on GitHub, where tasks live, how a change reaches a release, and who approves it. For people and AI agents. Setup, commands, code conventions and test procedures are in the documents linked from here, not in this file.

## Text on GitHub

An issue, pull request, comment or review says what is wrong, what to do or what changed, and why. It does not carry the discussion that led there: no decision history, quotes or work log.

## Issues

Known code defects and tasks that are ready to work on live in [GitHub Issues](https://github.com/viktorkasap/raindrop-bookmark-sync/issues). Do not add a bug list or task list to the repository.

Not issues: raw ideas, plans, drafts and personal status notes. Their author keeps them outside the repository.

Triage labels: [docs/agents/triage-labels.md](docs/agents/triage-labels.md).

## Security vulnerabilities

Do not open a public issue for a vulnerability. Report it privately: [Report a vulnerability](https://github.com/viktorkasap/raindrop-bookmark-sync/security/advisories/new).

## From an issue to a release

1. Take an issue.
2. Create the branch as described in "Branching workflow" in [AGENTS.md](AGENTS.md); it also gives the release flow.
3. Make the change. Setup and commands: "Commands" in [AGENTS.md](AGENTS.md); tests: [docs/tooling.md](docs/tooling.md) and [docs/test-scenarios.md](docs/test-scenarios.md).
4. Open the pull request and name the issue in it.
5. Checks: CI must pass; the review follows [docs/pr-review.md](docs/pr-review.md).
6. Merge: see "Who approves" below.
7. Close the issue after the fix is released to `main`. A merge into `develop` leaves it open.

## Who approves

Only the maintainer (the repository owner) approves and merges pull requests, and decides when `develop` is released to `main`.
