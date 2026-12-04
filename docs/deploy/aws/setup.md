# One-time AWS setup

These steps prepare a new AWS account for the Terraform in `infrastructure/aws`.

## 1. Bootstrap the Terraform state bucket

The state bucket cannot be created by the configuration that uses it. Create it first:

```bash
cd infrastructure/aws/bootstrap
terraform init
terraform apply
```

The bucket name is committed in `bootstrap/terraform.tfvars` and `../versions.tf`. Keep `bootstrap/terraform.tfstate`: it is local/git-ignored and needed if the bucket must be managed later.

## 2. Apply the main stack as an administrator

The first main apply creates the GitHub OIDC provider, deploy role, and the AWS resources the release workflow later manages:

```bash
cd infrastructure/aws
terraform init
terraform plan
terraform apply
```

Set `budget_alert_email` before applying (for example `TF_VAR_budget_alert_email=you@example.com terraform apply`, or a gitignored `*.auto.tfvars`). Do not commit a real alert email.

Later applies can use the GitHub Actions deploy role, except for admin-only deploy-role policy changes described below.

### Existing GitHub OIDC provider

An AWS account can have only one `https://token.actions.githubusercontent.com` OIDC provider. If one already exists, import it before apply:

```bash
terraform import aws_iam_openid_connect_provider.github \
  arn:aws:iam::<account-id>:oidc-provider/token.actions.githubusercontent.com
```

## 3. Configure the release workflow identity

The deploy role trusts this repository's release tags (`refs/tags/v*`) by default. After the admin apply:

```bash
gh variable set AWS_DEPLOY_ROLE_ARN --body "$(terraform -chdir=infrastructure/aws output -raw deploy_role_arn)"
gh variable set DEPLOY_TARGET --body aws
gh variable set AWS_REGION --body us-west-2   # optional; defaults to us-west-2
```

Optional: set the `BUDGET_ALERT_EMAIL` repository secret for new-account budget setup. The workflow reuses an existing budget's address when possible.

`CI_ENABLED=false` or `RELEASE_ENABLED=false` stops AWS deploys; if those repository variables are unset, CI and releases are on.

## 4. Admin-only deploy-role policy apply

`aws_iam_role_policy.deploy_terraform` in `infrastructure/aws/ci.tf` is intentionally applied by an administrator, not the release workflow deploy role. The deploy role cannot safely modify its own permissions.

If a change touches `ci.tf` or deploy-role permissions, an AWS administrator must apply it before the release workflow can deploy resources that depend on it:

```bash
terraform -chdir=infrastructure/aws apply -target=aws_iam_role_policy.deploy_terraform
```

## 5. Request GPU quota before enabling GPU clones

GPU clones are optional and off by default (`voice_gpu_enabled = false`). Before enabling them, request sufficient EC2 G/VT vCPU quota in `aws_region` (Service Quotas: *Running On-Demand G and VT instances*, `L-DB2E81BA`). New accounts often start at 0. Eight vCPUs allow two 4-vCPU GPU instances.

Also measure a cold GPU start before enabling GPU. `voice_gpu_scaleup_timeout_seconds` has no default and is required when `voice_gpu_enabled = true`; set it from measured cold boot, image pull, model copy and worker claim time. See [GPU on ECS](./gpu).

## 6. Add secrets and Turnstile

Terraform creates Secrets Manager secrets for the web-session signing key, API keys, and Turnstile. The signing key and initial API key have Terraform-managed versions; the Turnstile secret is created empty and filled out of band.

To enable Turnstile:

1. Create a Cloudflare Turnstile widget (Managed mode). Include the CloudFront domain, any custom web domain, and `localhost` for local testing.
2. Add the secret value:

   ```bash
   aws secretsmanager put-secret-value --region us-west-2 \
     --secret-id <app_name>/turnstile-secret-key --secret-string file://turnstile.txt
   ```

   Keep the key out of shell history by using a file. A running API picks it up on its next cold start / refresh path as implemented.
3. Set the public site key for web builds:

   ```bash
   gh variable set TURNSTILE_SITE_KEY --body <site-key>
   ```

With `web_session_require_turnstile=true` (default), `POST /api/web/session` returns `503` until the Turnstile secret is configured.

## 7. Stage models

Stage the pinned model files into the models bucket before the first clone run:

```bash
MODEL_BUCKET="$(terraform -chdir=infrastructure/aws output -raw model_bucket_uri)" \
  npx nx run voice-inference:stage-models
```

The normal AWS release workflow also stages models when `models.json`'s `bucketPrefix` changes.
