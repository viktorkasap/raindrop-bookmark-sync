# Contributing

How work goes in this project: how to report a problem, how a change reaches a release, and who approves it. Setup and development commands are under "Development" in [README.md](README.md#development).

## Text on GitHub

An issue, pull request, comment or review says what is wrong, what to do or what changed, and why. It does not carry the discussion that led there: no decision history, quotes or work log.

## Issues

Known code defects and tasks that are ready to work on live in [GitHub Issues](https://github.com/viktorkasap/raindrop-bookmark-sync/issues). Do not add a bug list or task list to the repository.

Not issues: raw ideas, plans, drafts and personal status notes.

## Security vulnerabilities

Do not open a public issue for a vulnerability. Report it privately: [Report a vulnerability](https://github.com/viktorkasap/raindrop-bookmark-sync/security/advisories/new).

## Branches

- `main` is the release branch. It is always stable, and store builds are cut from it. It receives changes only from `develop`, as a squash merge, after the extension is tested in a browser. Never commit directly to it.
- `develop` is the integration branch. Feature branches are merged here with a regular merge, so their history is kept, and are tested together.
- `feature/<issue number>-name` is the branch for one task, created from `develop`. If the task has no GitHub issue, name the branch `feature/name`. It is deleted after the merge.

## From an issue to a release

1. Take an issue.
2. Create a feature branch from `develop`.
3. Make the change. Unit tests live next to the code in `src/**/*.test.ts` and must not use the network.
4. Run `npm run check`.
5. Open a pull request into `develop` and name the issue in it.
6. CI must pass, and the maintainer reviews and merges the pull request.
7. The issue is closed after the fix is released to `main`. A merge into `develop` leaves it open.

## Credit

Everyone whose pull request is merged is credited in two places:

- The squash commit that releases the work to `main` names each contributor in a `Co-authored-by:` line with an email linked to their GitHub account (their GitHub no-reply address works), so that GitHub lists them among the contributors.
- The maintainer adds them to "Contributors" in [README.md](README.md#contributors).

## Who approves

Only the maintainer (the repository owner) approves and merges pull requests, and decides when `develop` is released to `main`.
