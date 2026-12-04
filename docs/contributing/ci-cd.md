# CI/CD switches

Repository variables switch the workflows off without editing them. Set them in Settings › Secrets and variables › Actions › Variables. Unset, or any value other than `false`, means on.

| Variable | `false` does |
|---|---|
| `CI_ENABLED` | Skips every CI job: lint, tests, coverage, commit and title checks, Dependabot auto-merge, and releases |
| `RELEASE_ENABLED` | Keeps CI, but merges to `main` no longer cut a release tag, so nothing is deployed |
| `DOCS_ENABLED` | Stops publishing this site. It's separate from `CI_ENABLED`, so the docs keep publishing while CI is off |

Skipped jobs count as passing, so pull requests can still be merged.

## Deploy target

EchoForge can run on Google Cloud or AWS. The repository variable `DEPLOY_TARGET` picks which one a release deploys to:

| `DEPLOY_TARGET` | A release tag runs | Also needs |
|---|---|---|
| `gcp` | `Deploy (GCP)`: `cloudbuild.yaml` in Cloud Build ([Release and deploy](/deploy/release)) | `GCP_WORKLOAD_IDENTITY_PROVIDER`, `GCP_RELEASE_SERVICE_ACCOUNT` |
| `aws` | `Deploy (AWS)` and `Stage models (AWS)` ([Release and deploy › AWS](/deploy/release#aws)) | `AWS_DEPLOY_ROLE_ARN` |
| unset, or anything else | Nothing. Releases are still tagged | |

Optional: `GCP_PROJECT_ID` (default `echoforge-494507`), `GCP_REGION` (default `us-central1`), `AWS_REGION` (default `us-west-2`) and the `BUDGET_ALERT_EMAIL` secret.

```bash
gh variable set DEPLOY_TARGET --body aws    # next release deploys to AWS
```

Switching only changes where the next release goes. The other cloud keeps running its last release until it's [torn down](/deploy/teardown), and the two don't share data. Jobs, sessions and samples last a day on either, so nothing needs moving. To move a release that's already tagged, run the new target's workflow from that tag (Actions › Deploy › Run workflow).

```bash
gh variable set CI_ENABLED --body false     # off
gh variable delete CI_ENABLED               # back on
```

::: info Current state
`CI_ENABLED` and `RELEASE_ENABLED` repository variables have been deleted, so CI and releases run by default. `DEPLOY_TARGET` is `aws`: release tags deploy to AWS. The Google Cloud deployment is [torn down but supported](/deploy/gcp) and can be brought back by setting `DEPLOY_TARGET=gcp` after restoring it.
:::
