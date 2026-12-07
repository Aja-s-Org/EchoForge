# AWS release and deploy

AWS releases are deployed by the GitHub Actions workflow `deploy-aws.yml`. The release tags are the same ones the shelved Google Cloud deployment used through Cloud Build.

## How a release reaches AWS

1. A merge to `main` runs the normal release flow. Release tags are created only for releasable changes; see [Releases](/contributing/releases) for the `#102` release-projects behavior and versioning details.
2. With `DEPLOY_TARGET=aws`, the release tag starts [`deploy-aws.yml`](https://github.com/Aja-s-Org/EchoForge/blob/main/.github/workflows/deploy-aws.yml). It assumes the AWS deploy role through GitHub OIDC; GitHub holds no AWS keys.
3. The workflow:
   - builds and pushes `backend-api`, `voice-inference`, and `voice-inference-gpu` to ECR, tagged `inputs-<hash>` and with the release tag. An image whose inputs haven't changed since it was last built is reused, not rebuilt (see [Image tags and skipped builds](#image-tags-and-skipped-builds));
   - builds `dist/apps/web` as a workflow artifact;
   - runs [`stage-models-aws.yml`](https://github.com/Aja-s-Org/EchoForge/blob/main/.github/workflows/stage-models-aws.yml) to stage `models.json`'s `bucketPrefix` when needed, writing a `_STAGED` marker;
   - runs `terraform plan` and `apply` in `infrastructure/aws` with each image's `inputs-<hash>` tag in `backend_api_image_tag`, `voice_inference_image_tag` and `voice_inference_gpu_image_tag`;
   - syncs the web build to the private S3 bucket and invalidates CloudFront `/*`.
4. The deploy stops before apply if a prior step fails or the plan would destroy/replace resources unexpectedly (unless explicitly allowed for the rollback/redeploy case described below).

Changes to the deploy role itself (`infrastructure/aws/ci.tf`) cannot be applied by the release workflow deploy role. Apply those as an AWS administrator first; see [One-time setup](./setup#_4-admin-only-deploy-role-policy-apply).

## Image tags and skipped builds

Each image is tagged `inputs-<hash>` (#143). The hash covers everything that goes into the image, so the same inputs always give the same tag. [`scripts/image-inputs.mjs`](https://github.com/Aja-s-Org/EchoForge/blob/main/scripts/image-inputs.mjs) computes it from:

- the build recipe: the Dockerfile path, the nx build command, the platforms and an `epoch` number;
- every git-tracked file under the image's input paths, by path, mode and content. Untracked files such as `dist/` and `node_modules/` never count;
- the script itself, so changing the scheme changes every tag.

| Image                 | Input paths                                                                                                                                                                                                                    |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `backend-api`         | `apps/backend-api/`, `packages/storage-utils/`, `package.json`, `package-lock.json`, `nx.json`, `tsconfig.base.json`, `.github/workflows/.node-version`, `.dockerignore`, `docs/job-schema.json`, `docs/job-event-schema.json` |
| `voice-inference`     | `apps/voice-inference/` (without `Dockerfile.gpu`), `.dockerignore`, `docs/job-schema.json`, `docs/job-event-schema.json`                                                                                                      |
| `voice-inference-gpu` | `apps/voice-inference/` (without `Dockerfile`), `.dockerignore`, `docs/job-schema.json`, `docs/job-event-schema.json`                                                                                                          |

`apps/voice-inference/` includes `requirements.txt`, `chatterbox.json` (the pinned Chatterbox commit) and `scripts/chatterbox.mjs`, which builds its wheel. The lists err on the side of including too much: tests and READMEs count too. The Dockerfiles copy only the two schema files from `docs/`, so other docs changes leave every image alone.

Every release commit bumps `version` in each workspace `package.json`. No image reads it, so `package.json` files are hashed with `version` and the `@echoforge/*` dependency versions blanked. Any other change to them counts.

In the workflow:

1. The `release` job computes the three tags and writes them to the run summary.
2. The `image-builds` jobs build each image once per architecture, each on a runner of that architecture (#146): `ubuntu-latest` for amd64 and `ubuntu-24.04-arm` for arm64, so nothing is emulated. That makes four jobs: `backend-api` (arm64), `voice-inference` (amd64 and arm64) and `voice-inference-gpu` (amd64). Each first checks ECR for the image's `inputs-<hash>` tag and, if it's there, stops: no `npm ci` or build. Otherwise it builds and pushes its image by digest only, with no tag, and passes the digest to the next job as a workflow artifact.
3. One `images` job per image checks ECR for the `inputs-<hash>` tag again. If it's there, the job only adds the release tag to that image with `aws ecr put-image` (no push or rebuild). That takes seconds. Otherwise it tags what `image-builds` pushed with `inputs-<hash>` and the release tag:
   - the CPU worker's two digests are merged into one multi-architecture manifest with `docker buildx imagetools create`, so Fargate pulls the same `inputs-<hash>` tag on X86_64 and ARM64;
   - a single-architecture image (`backend-api`, `voice-inference-gpu`) is tagged as it is with `aws ecr put-image`, because the API Lambda needs a plain image manifest, not a multi-architecture index.

   The release tag is left out if it's already in ECR, for example from a partial push before a re-run, because an immutable repository refuses to push an existing tag again. Only a "not found" answer from ECR counts as a missing tag: any other error, such as denied access or a missing repository, fails the job instead of starting a rebuild, and throttling is retried a few times first. The check is in [`.github/scripts/ecr-tag-exists.sh`](https://github.com/Aja-s-Org/EchoForge/blob/main/.github/scripts/ecr-tag-exists.sh).

   No per-architecture tag is ever pushed, so the immutable repositories only hold `inputs-*` and release tags. If a run fails between the builds and the tagging, the untagged per-architecture images expire under the lifecycle policy's untagged rule; a re-run that finds no `inputs-<hash>` tag rebuilds them.

4. Terraform gets each image's `inputs-<hash>` tag. An unchanged image keeps its URI, so its ECS task definition and the API Lambda stay as they are; the plan only shows changes for the images that were rebuilt.

The release tag on each image shows in ECR which releases shipped it; Terraform doesn't use it.

**Time saved.** Before #143 every release rebuilt every image, and the arm64 half of the CPU worker built under QEMU on an x64 runner, which took about 12 to 18 minutes. Now a release that doesn't touch the worker (most API, web or docs changes) skips it, and the images stage takes as long as the API build alone, a few minutes. A release that only touches web app source or docs skips all three. A release that changes the worker builds both halves at the same time on native runners (#146), so it takes about as long as the amd64 build, plus a short merge job.

**Native arm64 runners.** GitHub's standard arm64 Linux runner (2 cores) costs $0.005 a minute on private repositories, against $0.006 for x64, and both draw from the plan's included minutes. The arm64 jobs (`backend-api` and the CPU worker's arm64 half) run on it. A skipped image still starts its build jobs for the ECR check, which takes well under a minute each.

**Not covered.** Git can't see the base images (`python:3.12-slim-bookworm`, `public.ecr.aws/lambda/nodejs:24`), apt packages, unpinned pip build tools, or the settings of the build step in the workflow (build args, provenance). An image isn't rebuilt only because its base image has new security fixes. To force a rebuild, bump that image's `epoch` in `scripts/image-inputs.mjs`. When you add an input to a Dockerfile or an nx build target, add it there too; `scripts/image-inputs.test.mjs` checks that every `COPY` source in each Dockerfile is hashed.

Some consequences of hashing files rather than resolved versions:

- **Python dependencies only update with the worker.** Since #121 the Dockerfiles pin torch and torchaudio, and `requirements.txt` pins the Chatterbox dependencies exactly, but gives ranges for the service's own dependencies, and nothing pins what those pull in. Before #143 every release picked up their newest matching versions; now that only happens when the worker's inputs change or its `epoch` is bumped.
- **A rebuilt image can differ from the original.** If the lifecycle policy expires an image and a rollback rebuilds it, the new image has the same `inputs-*` tag but may have newer base images, apt packages and Python dependencies than the one first deployed under that tag.
- **The Python patch version isn't hashed.** The workflow asks `setup-python` for `3.12`, and the exact 3.12.x it installs (used by the nx build steps) isn't part of the hash.

To see what's hashed for an image: `node scripts/image-inputs.mjs files voice-inference`.

## Required repository configuration

| Variable / secret                       | Purpose                                                    |
| --------------------------------------- | ---------------------------------------------------------- |
| `DEPLOY_TARGET=aws`                     | Selects AWS release deployment                             |
| `AWS_DEPLOY_ROLE_ARN`                   | Role assumed by GitHub Actions OIDC                        |
| `AWS_REGION` (optional)                 | Defaults to `us-west-2`                                    |
| `BUDGET_ALERT_EMAIL` (secret, optional) | Used when the account has no existing budget alert address |
| `TURNSTILE_SITE_KEY` (optional)         | Baked into web builds when Turnstile is enabled            |

## Roll back or redeploy

Use Actions › **Deploy (AWS)** › **Run workflow**, and select the older release tag under **Use workflow from**. The workflow runs from that tag's checkout, applies that tag's Terraform, and uploads that tag's web build.

Images:

- **Releases since #143:** the hashes are computed from that tag's checkout, so they name exactly the images it deployed. If they're still in ECR they're reused, and Terraform goes back to the same image URIs. If the lifecycle policy has expired one, the workflow rebuilds it from that checkout under the same tag, which takes as long as a normal build.
- **Older releases:** they run the workflow as it was then, which looks for the release tag. Their images are kept until three newer images have been pushed to that repository; after that they're rebuilt from that checkout.

The ECR lifecycle policy keeps the newest `ecr_release_images_to_keep` (3) `inputs-*` images per repository, by push time. Images are only pushed when their inputs change, so three images can cover many releases. The deployed image is the newest one unless several deploys in a row pushed images and then failed before `apply`, or after a rollback (below). An image with an `inputs-*` tag is never expired by the rule for `v*` tags, however many release tags it has.

**After a rollback,** the deployed image can be an older one: a rollback that reuses an image doesn't push it again, so it keeps its original push time and is no longer the newest. A later deploy that pushes a new image and succeeds replaces it, but a few deploys in a row that push new images and then fail before `apply` can push the deployed image out of the newest `ecr_release_images_to_keep` `inputs-*` images, and the lifecycle policy expires it. Running ECS tasks keep working, but new tasks can't pull the image, and the API Lambda fails if it has to reload it. If that happens, redeploy the release that's running: its image is rebuilt under the same tag.

If the plan would destroy or replace resources, the run fails unless **allow_destroy** is explicitly selected. Use that only when the destruction/replacement is intended.

::: warning Rolling back past voice consent (#119)
Don't roll back to a release older than the one that added voice consent while jobs carrying `voiceConsent` or `voiceConsentExempt` are still queued or running. Older workers validate each job against a `job-schema.json` with `additionalProperties: false` that has neither field, so those jobs would fail. Wait for the queue to drain first.
:::

::: warning Rolling back past Chatterbox (#121)
The same applies to the release that switched to Chatterbox. Its API writes `expressiveness` and `pacing` on every job, and the F5-TTS workers of older releases reject a job with fields their `job-schema.json` doesn't list. Rolling back past it fails every job it created that hasn't finished, including queued ones. Wait for the queue to drain first. Model files are not a problem: workers can read every prefix in the models bucket, and `models/v1` (F5-TTS) is kept.
:::

## New model files

Model files live under `s3://<models bucket>/<bucketPrefix>`, with `bucketPrefix` in `apps/voice-inference/models.json`. When pinned model files change, change `bucketPrefix` too.

The next AWS deploy stages the new prefix before applying. To stage ahead of a release, run Actions › **Stage models (AWS)** from a release tag; select **force** only when intentionally re-uploading over an existing marker.

The workflow stages into the bucket from Terraform's `models_bucket_name` and the prefix from the checkout's `models.json` (#121); before that it used the prefix of the last apply. When it's done it writes `_STAGED` with the sha256 of the `models.json` it staged from:

```text
models.json sha256 <hex>
staged by GitHub Actions run <id> from <tag>
```

A deploy skips staging only when the marker names the sha256 of its own `models.json`. Any other marker, or one with no sha256 (written before #121), means the prefix may hold another release's files, so it stages again: files already there with the right size are skipped, and missing ones are uploaded. Each worker task also refuses to start if a Chatterbox file is missing.

Edge cases that remain:

- **Old tags' workflows** don't read the sha256. Run from a tag older than #121, the workflow skips any prefix that has a marker, and stages into the prefix of the last apply, not its own `models.json`'s. Rolling back to such a tag right after a release that moved the prefix (state still at `models/v2`) can stage that tag's files into `models/v2` if it has no marker; the next forward deploy finds a marker without its sha256 and stages the right files again. Files left over from the other release stay in the prefix, unused but copied by each worker at startup; delete them by hand if that matters.
- **Same name, same size, wrong content** isn't detected: staging compares sizes only. Pinned files only change with `bucketPrefix`, so this needs a hand-edited bucket. Use **force** after deleting the bad file.


## Manual web redeploy

For a site-only redeploy from a release checkout, see [Web hosting](./hosting#redeploy-only-the-site).
