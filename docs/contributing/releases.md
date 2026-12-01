# Releases

Every merge to `main` runs `nx release` after lint and tests pass. How a release tag then reaches Google Cloud is on [Release and deploy](/deploy/release).

## Commit titles decide the version

Pull requests are squash-merged, so the PR title becomes the commit message on `main`. It must be a [conventional commit](https://www.conventionalcommits.org/); a check enforces this.

| Title starts with | Release |
|---|---|
| `feat:` | Next `-alpha.N` (a minor bump underneath) |
| `fix:` | Next `-alpha.N` (a patch bump underneath) |
| `docs:`, `chore:`, `test:`, `ci:` and others | None; the run still succeeds |

## The alpha track

Releases use the alpha track (`--preid=alpha`). From `0.0.1`, the first releasable merge published `v0.1.0-alpha.0`; later ones publish `-alpha.1`, `-alpha.2`, and so on.

The release job:

- commits `chore(release): publish <version>` to `main`;
- bumps `backend-api`, `@echoforge/storage-utils` and `@echoforge/voice-cloning-addon`;
- tags that commit `v<version>`;
- creates a GitHub release with the same notes as the entry in [`CHANGELOG.md`](https://github.com/Aja-s-Org/EchoForge/blob/main/CHANGELOG.md).

That release commit doesn't trigger another release, and it uses its own concurrency group so it can't cancel a queued merge run. `voice-inference` is a Python project and isn't versioned by `nx release`; its `pyproject.toml` version stays as it is and the repository-wide tag covers it.

## The lock file

The release doesn't touch `package-lock.json` (`skipLockFileUpdate` in `nx.json`). Nx would refresh it with `npm install --package-lock-only`, and in CI, with `node_modules` already installed, npm 11 drops every entry that is only a peer dependency (`nx` itself, `reflect-metadata`, a nested `typescript`). That broke `npm ci` after `v0.1.0-alpha.0`.

The internal package versions in the lock file can lag behind. npm accepts that, and the next `npm install` brings them up to date.

## Previewing

```bash
npm run release:alpha:dry-run -- --first-release
```

## Graduating to a stable version

Run `Build & Test Main` with its `version` input on `main`, from the Actions UI or with:

```bash
gh workflow run "Build & Test Main" -f version=1.0.0
```

The workflow passes the version to `nx release` without `--preid=alpha`, uses the GitHub App to commit, tag and push (the main ruleset only lets the App push), and passes `--skip-publish` because the packages are private.

::: danger
Don't run `nx release 1.0.0` locally. The ruleset would reject its push, and without `--skip-publish` it would also try to publish the packages.
:::

## Dependabot

Dependabot patch and minor updates are squash-merged by the bot once CI is green. Major updates stay open for manual review.
