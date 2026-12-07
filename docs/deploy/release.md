# Release and deploy

::: warning Shelved
The Google Cloud deployment is shelved as of 2026-12-06. It isn't maintained or tested, and may fall behind AWS: accounts, credits and the Chatterbox model will be AWS-only. AWS is the supported deploy target; see [AWS](/deploy/aws/).
:::

Nothing large is built or uploaded from a local machine. A merge to `main` deploys like this:

<a class="diagram" href="/EchoForge/diagrams/release-pipeline.drawio.svg" target="_blank" title="Open full size"><img src="/diagrams/release-pipeline.drawio.svg" alt="Release pipeline: a merge to main runs Build & Test Main, which tags a release; the tag starts Cloud Build, which builds images, stages models, runs Terraform and deploys the web app"></a>

1. The release job in `.github/workflows/build-test-common.yml` runs `nx release` on the alpha track, as the `echoforge-bot` GitHub App. It tags `vX.Y.Z-alpha.N` when the merged commits include a `feat`, `fix` or `perf` that changes an app, a package or `infrastructure/`. Other merges (docs, chores) create no tag and deploy nothing. How versions are chosen is on [Releases](/contributing/releases).
2. With `DEPLOY_TARGET=gcp` ([Deploy target](/contributing/ci-cd#deploy-target)), the tag push starts the `Deploy (GCP)` workflow. It signs in to Google Cloud through Workload Identity Federation as `echoforge-github-release`, uploads the tag's checkout and runs [`cloudbuild.yaml`](https://github.com/Aja-s-Org/EchoForge/blob/main/cloudbuild.yaml) as `echoforge-deploy-sa`:
   - builds `backend-api` and `voice-inference` and pushes both, tagged with the release, the commit SHA and `latest` (the voice-inference build reuses the previous image's layers);
   - stages the model files if `models.json`'s `bucketPrefix` is new ([below](#new-model-files));
   - runs `terraform plan` and `apply` with `-var image_tag=<release>`;
   - deploys the web app to Firebase Hosting.
3. The workflow waits for the build and fails with it, linking the build's logs. A failed build, staging step or plan stops before `apply`, so the previous release keeps running.

Changing the job's image only affects new executions; clones already running finish on the old image.

`CI_ENABLED=false` or `RELEASE_ENABLED=false` (when those repository variables are set) change CI/release behaviour; unset means on. `DEPLOY_TARGET=aws` (the supported value) deploys to [AWS](./aws/release), the shelved `DEPLOY_TARGET=gcp` deploys here, and any other value deploys nowhere. See [CI/CD switches](/contributing/ci-cd).

## Every plan names the release

`image_tag` has no default and rejects `latest`, so a plan can't roll the services back by accident:

```bash
cd infrastructure/gcp
terraform init            # state is in gs://echoforge-tfstate-bf08ed2d
terraform plan -var image_tag="$(terraform output -raw image_tag)"
```

## Roll back

Actions › **Deploy (GCP)** › **Run workflow**, and pick the older release tag under **Use workflow from**. It rebuilds that tag's images and applies that tag's Terraform. Only tags that include the workflow (releases after #82) can be picked; for older ones, run the [manual deploy](#manual-deploy) from the older tag (`git checkout v0.1.0-alpha.0`).

To roll back only the images, without rebuilding, apply the older tag from the current checkout:

```bash
terraform apply -var image_tag=v0.1.0-alpha.0
```

## Manual deploy

For when CI is down:

```bash
npx nx run backend-api:deploy -c gcp --tag=<tag>
```

This uploads the checkout (minus `.gcloudignore`, a few MB) and runs the same `cloudbuild.yaml` in Cloud Build as `echoforge-deploy-sa`. Images are tagged with `<tag>`, so use the release tag you have checked out. You need `roles/cloudbuild.builds.editor` and `roles/iam.serviceAccountUser` on the deploy account.

To redeploy only the web app from a release checkout, see [Web hosting](./hosting#redeploy-only-the-site).

## New model files

Model files live under `gs://<models bucket>/<bucketPrefix>`, with `bucketPrefix` in `apps/voice-inference/models.json`. When the pinned files change, change `bucketPrefix` too, for example from `models/v1` to `models/v2`.

The next deploy then stages the files under the new prefix in Cloud Build (about 3 GB from Hugging Face, once), writes a `_STAGED` marker, and only then applies the job with the new `MODEL_BUCKET`. Deploys with an already-staged prefix skip the step. The old prefix stays until it's deleted by hand.

## Deploy service account

`echoforge-deploy-sa` (`ci.tf`) holds the roles Terraform needs: project IAM, service accounts, custom roles, and Secret Manager secrets with their IAM (`roles/secretmanager.admin`). That makes it effectively a project admin, so only the trigger and maintainers use it, and no key exists for it.

`Deploy (GCP)` doesn't use it directly. It signs in as `echoforge-github-release` through the `github` Workload Identity pool (`ci.tf`), which accepts only release tags (`refs/tags/v*`) from this repository, so GitHub holds no JSON key. That account can start Cloud Build builds, upload to the `<project>-build-sources` bucket (kept for a day) and act as `echoforge-deploy-sa`, nothing else. Changing the pool or those grants needs an administrator: the deploy account can only read them.

## AWS

For the full AWS deployment flow, see [AWS › Release and deploy](./aws/release). Summary:

On AWS the same release tag starts the GitHub Actions workflow
[`deploy-aws.yml`](https://github.com/Aja-s-Org/EchoForge/blob/main/.github/workflows/deploy-aws.yml)
instead of Cloud Build. It signs in to AWS as the deploy role through GitHub OIDC, so GitHub holds no AWS keys, and the role only trusts release tags (`refs/tags/v*`).

1. **Images:** tags `backend-api`, `voice-inference` and `voice-inference-gpu` as `echoforge/<image>:inputs-<hash>`, a hash of everything that goes into the image. An image whose tag is already in ECR is reused and only gets the release tag added; the others are built and pushed with both tags, reusing the layers of the previous image. See [Image tags and skipped builds](./aws/release#image-tags-and-skipped-builds).
2. **Web:** builds `dist/apps/web` in its own job and keeps it as a workflow artifact ([Web hosting](./hosting#aws-s3-and-cloudfront)).
3. **Models:** runs [`stage-models-aws.yml`](https://github.com/Aja-s-Org/EchoForge/blob/main/.github/workflows/stage-models-aws.yml), which stages `models.json`'s `bucketPrefix` into the models bucket once and writes a `_STAGED` marker. Later deploys with the same prefix skip it.
4. **Terraform:** `plan` and `apply` in `infrastructure/aws` with each image's `inputs-<hash>` tag, so unchanged images don't change their task definitions or the Lambda. The deploy stops before `apply` if any step failed, or if the plan destroys or replaces anything (see below).
5. **Site:** after `apply`, syncs the build to the private S3 bucket and invalidates `/*` on CloudFront.

The run's summary lists the plan's changes. Changes to the deploy role itself (`ci.tf`) are refused by AWS for the role, so apply those as an administrator.

### Turning it on

1. Apply `infrastructure/aws` once as an administrator (it creates the OIDC provider and the deploy role).
2. Set the repository variable `AWS_DEPLOY_ROLE_ARN` to `terraform output -raw deploy_role_arn`, and `DEPLOY_TARGET` to `aws` ([Deploy target](/contributing/ci-cd#deploy-target)). Until both are set, the workflows skip every job.
3. Optionally set `AWS_REGION` (default `us-west-2`) and, for a new account without the budget yet, the `BUDGET_ALERT_EMAIL` secret. Otherwise the workflow reuses the existing budget's address, masked in the logs.

`CI_ENABLED=false` or `RELEASE_ENABLED=false` stops AWS deploys too, as on GCP.

### Roll back or redeploy

Actions › **Deploy (AWS)** › **Run workflow**, and pick the older release tag under **Use workflow from**. Its image hashes are computed from that tag's checkout, so its images are reused if ECR still has them and rebuilt otherwise; then that tag's Terraform is applied and its web build uploaded ([details](./aws/release#roll-back-or-redeploy)). The run fails if the plan destroys or replaces resources; tick **allow_destroy** only when that's intended.

### New model files on AWS

Change `bucketPrefix` in `models.json` as above. The next deploy stages it before applying. To stage ahead of a release, run Actions › **Stage models (AWS)** from a release tag; tick **force** to upload again over an existing marker.
