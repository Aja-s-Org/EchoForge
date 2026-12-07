# CI/CD switches

Repository variables switch the workflows off without editing them. Set them in Settings › Secrets and variables › Actions › Variables. Unset, or any value other than `false`, means on.

| Variable          | `false` does                                                                                             |
| ----------------- | -------------------------------------------------------------------------------------------------------- |
| `CI_ENABLED`      | Skips every CI job: lint, tests, coverage, commit and title checks, Dependabot auto-merge, and releases  |
| `RELEASE_ENABLED` | Keeps CI, but merges to `main` no longer cut a release tag, so nothing is deployed                       |
| `DOCS_ENABLED`    | Stops publishing this site. It's separate from `CI_ENABLED`, so the docs keep publishing while CI is off |

Skipped jobs count as passing, so pull requests can still be merged.

## AWS deploy

Release tags deploy to AWS through `deploy-aws.yml`, assuming the deploy role through GitHub OIDC. There is no target switch: `DEPLOY_TARGET` is no longer read.

| Configuration                           | Purpose                                                    |
| --------------------------------------- | ---------------------------------------------------------- |
| `AWS_DEPLOY_ROLE_ARN`                   | Role assumed by GitHub Actions OIDC                        |
| `AWS_REGION` (optional)                 | Defaults to `us-west-2`                                    |
| `BUDGET_ALERT_EMAIL` (secret, optional) | Used when the account has no existing budget alert address |
| `TURNSTILE_SITE_KEY` (optional)         | Baked into web builds when Turnstile is enabled            |

```bash
gh variable set AWS_DEPLOY_ROLE_ARN --body "$(terraform -chdir=infrastructure/aws output -raw deploy_role_arn)"
gh variable set AWS_REGION --body us-west-2   # optional; defaults to us-west-2
```

To deploy an existing release tag, run **Deploy (AWS)** from that tag (Actions › Deploy › Run workflow). The workflow checks out that tag and applies its Terraform and web build. See [AWS › Release and deploy](/deploy/aws/release).

```bash
gh variable set CI_ENABLED --body false     # off
gh variable delete CI_ENABLED               # back on
```

::: info Current state
`CI_ENABLED` and `RELEASE_ENABLED` repository variables have been deleted, so CI and releases run by default. A release tag deploys to AWS when `AWS_DEPLOY_ROLE_ARN` is set.
:::
