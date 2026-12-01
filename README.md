# EchoForge

Node.js and C++ Demo of a Voice Cloning App

[![License](https://img.shields.io/badge/license-ISC-blue.svg)](./LICENSE)

## 🎤 Voice cloning API

The primary flow uses presigned cloud-storage URLs so samples up to 50 MB never
pass through the API: request an upload URL, upload directly with the returned
headers, queue with `/api/voice/clone`, then poll for a presigned download URL.
See [Voice Cloning API](./apps/backend-api/VOICE_CLONING_API.md) and the
[backend API README](./apps/backend-api/README.md). A Postman collection with
the happy path and negative cases is in
[`apps/backend-api/postman/`](./apps/backend-api/postman/).

`POST /api/voice/clone-with-upload` remains a 10 MB convenience path.

## 📊 Testing

Comprehensive test suite with coverage reporting. View coverage in pull request comments or run locally:

```bash
npm test
open coverage/apps/backend-api/index.html
```

- [Test Coverage Details →](./TEST_COVERAGE.md)
- [Testing Quick Start →](./TESTING_QUICK_START.md)

## 🚀 Releases

Every merge to `main` runs `nx release` after lint and tests pass. PR titles
must be conventional commits because a squash merge uses the title as the
commit message on `main`; on the alpha track a `feat:` or `fix:` produces the
next `-alpha.N` (the underlying bump is minor or patch respectively). `docs:`,
`chore:`, `test:`, `ci:` and similar commits produce no release, and the run
still succeeds.

Releases currently use the alpha track (`--preid=alpha`). From `0.0.1` the
first releasable merge publishes `v0.1.0-alpha.0`; later releasable merges
publish `v0.1.0-alpha.1`, `-alpha.2`, and so on. The release job commits
`chore(release): publish <version>` to `main`, bumps `backend-api`,
`@echoforge/storage-utils` and `@echoforge/voice-cloning-addon`, tags that
commit as `v<version>`, and creates a GitHub release with the same notes as the
entry in the root [`CHANGELOG.md`](./CHANGELOG.md).

The release does not touch `package-lock.json` (`skipLockFileUpdate` in
`nx.json`). Nx would refresh it with `npm install --package-lock-only`, and in
CI, where `node_modules` is already installed, npm 11 drops every entry that is
only a peer dependency (`nx` itself, `reflect-metadata`, a nested
`typescript`). That broke `npm ci` after `v0.1.0-alpha.0`. The internal package
versions in the lock file can lag behind; npm accepts that, and the next
`npm install` brings them up to date.
That release commit does not trigger another release, and it uses its own
concurrency group so it cannot cancel a queued merge run. `voice-inference` is
a Python project and is not versioned by `nx release`; its `pyproject.toml`
version stays as it is and the repo-wide tag covers it.

Before the first tag, preview everything locally with:

```bash
npm run release:alpha:dry-run -- --first-release
```

To graduate from the alpha track to a stable version, run `Build & Test Main`
with its `version` input on `main`, either from the Actions UI or with:

```bash
gh workflow run "Build & Test Main" -f version=1.0.0
```

The workflow passes the version to `nx release` without `--preid=alpha`, uses
the GitHub App to commit, tag and push (the main ruleset only lets the App
push), and passes `--skip-publish` because the packages are private. Do not
run `nx release 1.0.0` locally: its push would be rejected by the ruleset, and
without `--skip-publish` it would also try to publish the packages.

Dependabot patch and minor updates are squash-merged by the bot once CI is
green; major updates stay open for manual review.

### Turning CI/CD off

Two repository variables (Settings > Secrets and variables > Actions >
Variables) switch the workflows off without editing them. Unset or any value
other than `false` means on.

| Variable | `false` does |
|---|---|
| `CI_ENABLED` | Skips every job: lint, tests, coverage, commit and title checks, Dependabot auto-merge, and releases. |
| `RELEASE_ENABLED` | Keeps CI, but merges to `main` no longer cut a release tag, so nothing is deployed. |

Skipped jobs count as passing, so pull requests can still be merged.

```bash
gh variable set CI_ENABLED --body false     # off
gh variable delete CI_ENABLED               # back on
```

Both are `false` while the GCP deployment is torn down
(see [infrastructure/gcp/README.md](infrastructure/gcp/README.md#teardown)).
