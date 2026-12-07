# Releases

Every merge to `main` runs `nx release` after lint and tests pass. How a release tag then reaches AWS is on [AWS › Release and deploy](/deploy/aws/release).

## Commit titles decide the version

Pull requests are squash-merged, so the PR title becomes the commit message on `main`. It must be a [conventional commit](https://www.conventionalcommits.org/); a check enforces this.

| Title starts with                            | Release                                   |
| -------------------------------------------- | ----------------------------------------- |
| `feat:`                                      | Next `-alpha.N` (a minor bump underneath) |
| `fix:`                                       | Next `-alpha.N` (a patch bump underneath) |
| `docs:`, `chore:`, `test:`, `ci:` and others | None; the run still succeeds              |

## The alpha track

Releases use the alpha track (`--preid=alpha`). From `0.0.1`, the first releasable merge published `v0.1.0-alpha.0`; later ones publish `-alpha.1`, `-alpha.2`, and so on.

The release job:

- commits `chore(release): publish <version>` to `main`;
- bumps every release project together: `backend-api`, `web`, `voice-inference`, `infrastructure` and `@echoforge/storage-utils`;
- tags that commit `v<version>`;
- creates a GitHub release with the same notes as the entry in [`CHANGELOG.md`](https://github.com/Aja-s-Org/EchoForge/blob/main/CHANGELOG.md).

That release commit doesn't trigger another release, and it uses its own concurrency group so it can't cancel a queued merge run. Nx only counts a `feat`, `fix` or `perf` commit toward a release if it changes files inside a release project (`release.projects` in `nx.json`). By default nx doesn't bump the version for `perf`, so `nx.json` sets it to a patch bump; before that, merging #131 (`perf(aws)`) cut no release. `voice-inference` (Python) and `infrastructure` (Terraform) each have a private `package.json` that only carries the release version, so a commit that changes only the worker or only Terraform still cuts a release. Before they were listed, a merge that only changed `infrastructure/aws/terraform.tfvars` succeeded without a tag and deployed nothing. The worker's `pyproject.toml` version stays as it is; the repository-wide tag covers it.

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

Dependabot patch and minor updates are squash-merged by the bot once CI is green. Major updates get a PR comment explaining they are not auto-merged and stay open for manual review and merge.
