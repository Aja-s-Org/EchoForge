# AWS release and deploy

AWS releases are deployed by the GitHub Actions workflow `deploy-aws.yml`. The release tags are the same ones the shelved Google Cloud deployment used through Cloud Build.

## How a release reaches AWS

1. A merge to `main` runs the normal release flow. Release tags are created only for releasable changes; see [Releases](/contributing/releases) for the `#102` release-projects behavior and versioning details.
2. With `DEPLOY_TARGET=aws`, the release tag starts [`deploy-aws.yml`](https://github.com/Aja-s-Org/EchoForge/blob/main/.github/workflows/deploy-aws.yml). It assumes the AWS deploy role through GitHub OIDC; GitHub holds no AWS keys.
3. The workflow:
   - builds and pushes `backend-api`, `voice-inference`, and `voice-inference-gpu` to ECR as immutable `v*` release tags (skips tags already present);
   - builds `dist/apps/web` as a workflow artifact;
   - runs [`stage-models-aws.yml`](https://github.com/Aja-s-Org/EchoForge/blob/main/.github/workflows/stage-models-aws.yml) to stage `models.json`'s `bucketPrefix` when needed, writing a `_STAGED` marker;
   - runs `terraform plan` and `apply` in `infrastructure/aws` with `voice_inference_image_tag=<tag>` and `backend_api_image_tag=<tag>`;
   - syncs the web build to the private S3 bucket and invalidates CloudFront `/*`.
4. The deploy stops before apply if a prior step fails or the plan would destroy/replace resources unexpectedly (unless explicitly allowed for the rollback/redeploy case described below).

Changes to the deploy role itself (`infrastructure/aws/ci.tf`) cannot be applied by the release workflow deploy role. Apply those as an AWS administrator first; see [One-time setup](./setup#_4-admin-only-deploy-role-policy-apply).

## Required repository configuration

| Variable / secret                       | Purpose                                                    |
| --------------------------------------- | ---------------------------------------------------------- |
| `DEPLOY_TARGET=aws`                     | Selects AWS release deployment                             |
| `AWS_DEPLOY_ROLE_ARN`                   | Role assumed by GitHub Actions OIDC                        |
| `AWS_REGION` (optional)                 | Defaults to `us-west-2`                                    |
| `BUDGET_ALERT_EMAIL` (secret, optional) | Used when the account has no existing budget alert address |
| `TURNSTILE_SITE_KEY` (optional)         | Baked into web builds when Turnstile is enabled            |

## Roll back or redeploy

Use Actions › **Deploy (AWS)** › **Run workflow**, and select the older release tag under **Use workflow from**. The workflow reuses immutable images already in ECR, applies that tag's Terraform, and uploads that tag's web build.

If the plan would destroy or replace resources, the run fails unless **allow_destroy** is explicitly selected. Use that only when the destruction/replacement is intended.

::: warning Rolling back past voice consent (#119)
Don't roll back to a release older than the one that added voice consent while jobs carrying `voiceConsent` or `voiceConsentExempt` are still queued or running. Older workers validate each job against a `job-schema.json` with `additionalProperties: false` that has neither field, so those jobs would fail. Wait for the queue to drain first.
:::

## New model files

Model files live under `s3://<models bucket>/<bucketPrefix>`, with `bucketPrefix` in `apps/voice-inference/models.json`. When pinned model files change, change `bucketPrefix` too.

The next AWS deploy stages the new prefix before applying. To stage ahead of a release, run Actions › **Stage models (AWS)** from a release tag; select **force** only when intentionally re-uploading over an existing marker.

## Manual web redeploy

For a site-only redeploy from a release checkout, see [Web hosting](./hosting#redeploy-only-the-site).
