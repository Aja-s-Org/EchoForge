# CI/CD switches

Repository variables switch the workflows off without editing them. Set them in Settings › Secrets and variables › Actions › Variables. Unset, or any value other than `false`, means on.

| Variable | `false` does |
|---|---|
| `CI_ENABLED` | Skips every CI job: lint, tests, coverage, commit and title checks, Dependabot auto-merge, and releases |
| `RELEASE_ENABLED` | Keeps CI, but merges to `main` no longer cut a release tag, so nothing is deployed |
| `DOCS_ENABLED` | Stops publishing this site. It's separate from `CI_ENABLED`, so the docs keep publishing while CI is off |

AWS deploys ([Release and deploy](/deploy/release#aws)) also need the repository variable `AWS_DEPLOY_ROLE_ARN`. Unset, the `Deploy (AWS)` and `Stage models (AWS)` workflows skip every job. `AWS_REGION` (default `us-west-2`) and the `BUDGET_ALERT_EMAIL` secret are optional.

Skipped jobs count as passing, so pull requests can still be merged.

```bash
gh variable set CI_ENABLED --body false     # off
gh variable delete CI_ENABLED               # back on
```

::: info Current state
`CI_ENABLED` and `RELEASE_ENABLED` are both `false` while the Google Cloud deployment is [torn down](/deploy/teardown).
:::
