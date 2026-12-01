# EchoForge on GCP

Terraform for the GCP deployment. Voice clones run as Cloud Run jobs; the
public API only handles requests and Firestore state, so it can scale to zero.

| Resource | Purpose |
|---|---|
| `google_cloud_run_v2_service.api` (`modules/gcp_backend`) | `backend-api`, public, scales to zero; internal routes require OIDC |
| `google_cloud_run_v2_job.voice_clone` | One clone per execution with `max_retries = 0`, a 3-hour task timeout (the worker stops itself 5 minutes before it) and no idle cost |
| `google_pubsub_topic.clone_jobs` | Queued job IDs, pushed to the API dispatcher |
| `google_pubsub_topic.job_events` | Ordered progress events from the worker, pushed to the API store |
| `google_cloud_scheduler_job.sweep` | Recovers expired leases and dropped messages |
| `google_firestore_database.voice_jobs` | Native Firestore `voice-jobs` collection, with a 1-day TTL on `expiresAt` |
| `google_storage_bucket.samples` | Uploaded voice samples and generated audio (deleted after 1 day) |
| `google_storage_bucket.models` | Model files each job copies at startup |
| `google_storage_bucket.tf_state` | Terraform state (versioned, locked by the GCS backend) |
| `google_firestore_field.web_sessions_ttl` | Expires per-tab session records after the token's `expiresAt` ([Browser web sessions](#browser-web-sessions-58)) |
| `google_secret_manager_secret` / `google_secret_manager_secret_version` | Web-session signing key and optional Turnstile secret, injected into Cloud Run as plain env vars ([Browser web sessions](#browser-web-sessions-58)) |
| `random_password.web_session_signing_key` | Generates the 64-character signing key; the value is only in Secret Manager and Terraform state, never in Git |
| `google_secret_manager_secret_iam_member` | `roles/secretmanager.secretAccessor` on each secret, granted only to the API service account |
| `google_cloudbuild_trigger.release_deploy` | Builds and deploys every release tag as `echoforge-deploy-sa` ([Release and deploy](#release-and-deploy-50)) |
| `gpu.tf` and `scripts/vertex-gpu-endpoint.sh` | Optional Vertex AI L4 endpoint for long clones, off by default; see [GPU clones](#gpu-clones-on-vertex-ai-52) |

## Presigned uploads and downloads

Clients upload samples directly to `google_storage_bucket.samples`. The API
signs a five-minute GCS V4 `PUT` that includes
`x-goog-content-length-range: 0,voice_sample_max_bytes`, and returns the exact
headers to send. Completed results are signed for 15 minutes with a fixed
`attachment; filename="<jobId>.wav"` disposition; the API no longer streams WAV
bytes. Results and samples are deleted after one day by bucket lifecycle.

V4 signing on Cloud Run uses the API service account's own
`iam.serviceAccounts.signBlob` permission. Terraform enables
`iamcredentials.googleapis.com` and grants `roles/iam.serviceAccountTokenCreator`
**only on the backend service account** (self-impersonation), not project-wide,
so the API cannot sign as the Pub/Sub, Scheduler, or worker identities.

The samples bucket CORS is controlled by `cors_origins` (default
`http://localhost:4200`) and permits `PUT`/`GET` with `Content-Type` and
`x-goog-content-length-range`. The shared sample limit is
`voice_sample_max_bytes` (default `52428800`); it is passed to both the API and
the Cloud Run job as `VOICE_SAMPLE_MAX_BYTES`. Set both variables in `terraform.tfvars` for production.

## Browser web sessions (#58)

A browser tab gets a short-lived token from `POST /api/web/session` instead of
holding the API key. The API reads the two secret values and seven limits as
ordinary environment variables; Cloud Run resolves the secrets through the API
service account's `roles/secretmanager.secretAccessor` grant, so the container
uses no cloud SDK. See
[`apps/backend-api/VOICE_CLONING_API.md`](../../apps/backend-api/VOICE_CLONING_API.md)
for the request/response flow.

| Environment variable | Default | Source |
|---|---|---|
| `WEB_SESSION_SIGNING_KEY` | generated 64-character key | Secret Manager `<app_name>-web-session-signing-key`, version written from `random_password.web_session_signing_key` (no value in Git) |
| `TURNSTILE_SECRET_KEY` | not mounted | Secret Manager `<app_name>-turnstile-secret-key`, version added by hand; mounted when `turnstile_enabled = true` |
| `WEB_SESSION_REQUIRE_TURNSTILE` | `true` (`false` in this project's `terraform.tfvars` for the alpha) | `web_session_require_turnstile`: when true and no Turnstile secret is mounted, `POST /api/web/session` returns 503; when false, sessions are issued without a bot check |
| `ECHOFORGE_API_KEYS` | one generated `sk_…` key | Secret Manager `<app_name>-api-keys` (comma-separated); first version from `random_password.service_api_key`, later versions added by hand |
| `TRUST_PROXY_HOPS` | `1` | `api_trust_proxy_hops`: 1 for Cloud Run alone, 2 behind a Firebase Hosting rewrite |
| `WEB_SESSION_TTL_SECONDS` | `43200` (12 h) | `web_session_ttl_seconds` |
| `WEB_SESSION_MAX_AGE_SECONDS` | `604800` (7 days) | `web_session_max_age_seconds` |
| `WEB_SESSION_REFRESH_GRACE_SECONDS` | `3600` (1 h) | `web_session_refresh_grace_seconds` |
| `WEB_SESSION_MAX_ACTIVE_JOBS` | `2` | `web_session_max_active_jobs` |
| `WEB_SESSION_MAX_CLONES_PER_HOUR` | `10` | `web_session_max_clones_per_hour` |
| `WEB_SESSION_MAX_CREATES_PER_IP_PER_HOUR` | `20` | `web_session_max_creates_per_ip_per_hour` |

The generated signing key and service API key are stored in Terraform state as
well as Secret Manager; the state bucket in `ci.tf` is private and versioned, so
restrict access to it. Read the service key with
`terraform output -raw service_api_key`.

**API keys.** Only keys listed in `ECHOFORGE_API_KEYS` are accepted; a key
prefix alone is not a credential, and with the variable empty every API key is
rejected. To add or rotate keys, add a new version holding the whole list:
`printf 'sk_one,ek_two' | gcloud secrets versions add <app_name>-api-keys --data-file=-`.
Cloud Run reads `latest` when a new revision starts, so redeploy (or release) to
pick it up.

**Turnstile.** Terraform owns the secret but never its value, so release builds
cannot drop it. Add the value once with
`printf '<secret>' | gcloud secrets versions add <app_name>-turnstile-secret-key --data-file=-`,
then set `turnstile_enabled = true`. Until then, with
`web_session_require_turnstile = true` (the default), the deployed API refuses
to create web sessions (503) rather than skip the bot check.

This project runs the alpha (until #62) with `web_session_require_turnstile = false` and
tighter limits in `terraform.tfvars` (1 active job per tab, 5 new sessions per
IP per hour). Sessions are then issued without a bot check; the per-IP and
per-session limits and `voice_job_max_concurrent` still bound the queue and the
spend. To turn Turnstile on, add the secret version, set
`turnstile_enabled = true`, and remove the `web_session_require_turnstile`
line. Without a signing key, `/api/web/*` returns 503; the API-key routes keep
working either way.

## Web app on Firebase Hosting (#59)

The browser app (`apps/web`) is served at `https://<project>.web.app`
(`terraform output web_url`). `hosting.tf` enables the Firebase APIs, adds
Firebase to the project and creates the default Hosting site; the release
build's `deploy-web` step uploads `dist/apps/web` with `firebase deploy`, after
`terraform apply`. `firebase.json` at the repository root rewrites `/api/**` to
the `echoforge-api` Cloud Run service, so the page and the API share one origin
and no CORS is needed for API calls.

Two settings in `terraform.tfvars` follow from that:

- `api_trust_proxy_hops = 2`, because the rewrite adds a proxy hop in front of
  Cloud Run. Without it, every visitor would share the Firebase proxy's address
  for the per-IP session limit. A caller going straight to the `run.app` URL can
  then put one made-up address in `X-Forwarded-For`; Turnstile (#62) is the
  real defence against that.
- `cors_origins` lists both Hosting domains, because the browser uploads samples
  straight to the bucket.

To redeploy only the site from a checkout of a release tag:
`npx nx build web && npx firebase-tools deploy --only hosting --project <project>`.

## Job flow

1. A public API request writes a job document to Firestore and publishes
   `{ jobId }` to `clone-jobs`.
2. Pub/Sub pushes the message to `/api/internal/clone-jobs`. The dispatcher
   claims one of `voice_job_max_concurrent` slots and launches
   `echoforge-voice-clone` with `JOB_ID` set.
3. The worker claims the document, generates the audio and publishes ordered
   `job-events`: `running` → `transcribing` → `generating` → `uploading` →
   `completed` or `failed`. (`queued` is a job status, not an event.) A
   GPU-routed job instead sends `running` → `provisioning` (only while the
   endpoint scales up from zero) → `generating` → `completed` or `failed`.
4. Pub/Sub pushes those events to `/api/internal/job-events`; the API applies
   them atomically to Firestore and frees the slot.
5. Clients poll the public job endpoints and see progress while the job runs.
   A second clone submitted at the cap stays queued until a slot is released.
   The Scheduler sweep republishes stale work.

The API selects the Firestore store with `JOB_STORE=firestore`. Job documents
share [`docs/job-schema.json`](../../docs/job-schema.json) with the worker, and
events share [`docs/job-event-schema.json`](../../docs/job-event-schema.json).
`apps/backend-api/JOB_STORE.md` documents the local in-memory mode and the
Firestore emulator test command. The `VoiceInferenceService` HTTP client and
the `voice-inference` HTTP app stay for the local launcher path; GCP no longer
deploys the private inference service or passes `VOICE_INFERENCE_*` variables
to the API.

## Model access measurement (#43)

The GCP job keeps the copy-at-startup path (`MODEL_BUCKET`) because the
read-only GCS FUSE alternatives were much slower. The worker can still read an
already-populated `MODEL_DIR` with `MODEL_BUCKET` unset.

#41 measured both paths locally in the built image (4 vCPU, one clone with
Whisper transcription). Seconds, except peak memory:

| Model access | Stage | Load | Transcribe | Generate | Peak memory |
|---|---:|---:|---:|---:|---:|
| Copy at startup | 24.4 | 6.6 | 18.6 | 68.4 | 6.54 GiB |
| Mounted read-only tree | 0 | 10.7 | 21.7 | 68.1 | 6.54 GiB |

The mounted row used a local bind mount, not GCS FUSE: it omits Cloud Storage
network latency and is an optimistic proxy for a warm cache. #43 therefore ran
the same clone through the deployed 4 vCPU / 16 GiB Cloud Run job. Stage and
load come from worker logs; transcribe/generate from API stage transitions;
peak memory is the maximum `run.googleapis.com/container/memory/usage` mean in
each execution's time window:

| Model access (GCP) | Stage | Load | Transcribe | Generate | Peak memory |
|---|---:|---:|---:|---:|---:|
| Copy at startup | 25 s | 3.5 s F5-TTS (~51 s from sync to ready, including imports) | 12 s (includes 0.5 s Whisper load) | 188 s | 8.03 GiB |
| GCS FUSE, default mount | 0 | 6m49s F5-TTS | >8m51s Whisper load before cancellation; no result | not reached | 4.92 GiB |
| GCS FUSE, tuned mount | 0 | 7m15s F5-TTS | 12m51s (includes 12m33s Whisper load) | 232 s | 5.39 GiB |

Whisper is loaded lazily inside the transcribe stage, so its weight-load time
is reported in Transcribe, not Load.

Executions were `echoforge-voice-clone-kzd7d` (copy),
`echoforge-voice-clone-m9vqk` (default, cancelled) and
`echoforge-voice-clone-c5qt6` (tuned).

The tuned mount used `only-dir=models/v1`, `sequential-read-size-mb=200` and
`client-protocol=grpc`; it did not recover the loss. The default mount was
cancelled after Whisper spent almost nine minutes loading weights through
FUSE. Copy-at-startup costs about 25 s once, then loads in seconds, whereas
FUSE makes every read a Cloud Storage request. The job therefore keeps
`MODEL_BUCKET` and 16 GiB: the copied weights count against the container's
in-memory filesystem, and the deployed copy peak is 8.03 GiB (the job was
killed at 8 GiB on Cloud Run in #36 as soon as Whisper loaded).

## Clone time by text length (#35)

Measured on 2026-11-30 through the deployed API (`request-upload` → `clone` →
`jobs/:id`), one clone at a time, on the job as configured on `main`:
4 vCPU / 16 GiB, `TORCH_NUM_THREADS=4`, one F5-TTS chunk at a time, models
copied at startup. Every clone used the same 5.3 s mono 24 kHz reference with a
`sampleTranscript`, so Whisper did not run.

| Text | Chunks | Execution start | Model copy | Load | Generate | Upload | End to end | Speech out | Speech s per generation s | Peak memory |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 202 chars | 2 | 35 s | 43 s | 44 s | 386 s (6.4 min) | <10 s | 508 s (8.5 min) | 19.0 s | 0.049 (20×) | 5.1 GiB |
| 1013 chars | 8 | 58 s | 44 s | 52 s | 1571 s (26 min) | <10 s | 1726 s (29 min) | 94.8 s | 0.060 (17×) | 5.3 GiB |
| 2511 chars | 18 | 31 s | 45 s | 55 s | 4722 s (79 min) | <10 s | 4853 s (81 min) | 235.1 s | 0.050 (20×) | 5.4 GiB |
| 4883 chars | 34 | 105 s | 45 s | 55 s | 9037 s (2 h 31 min) | <10 s | 9241 s (2 h 34 min) | 457.1 s | 0.051 (20×) | 5.6 GiB |

- **Execution start** is from the execution's creation to the worker's
  Firestore claim. **Model copy** is from the claim to the `Synced` log line.
  **Load** is from there to `Model loaded`, including Python imports.
  **Generate** is from `Model loaded` to the `uploading` stage, and includes
  the few seconds of reference preparation. The API was polled every 10 s, so
  the upload never showed up as a separate stage; it took under 10 s.
- **Peak memory** is the 99th percentile of
  `run.googleapis.com/container/memory/utilizations` in each execution's
  window, times 16 GiB. It is lower than the 8.03 GiB in #43, because Whisper
  is not loaded when a `sampleTranscript` is given.
- Executions: `echoforge-voice-clone-fp4ps`, `-4v6xh`, `-d89fl` and `-tt4vx`.

**What the numbers mean:**
- Generation runs at about 20× real time and grows linearly with the text, at
  1.85–1.91 s per character (1.55 for the 1013-character run). The output is
  about 0.094 s of speech per character.
- The fixed cost per clone (start, copy, load) was 122–204 s. Execution start
  varies the most: 31–105 s.
- A ~5000-character clone takes about 2 h 34 min. That fits under the 3-hour
  task timeout, but with only about 12% margin to the worker's deadline.
- At Cloud Run job list prices (4 vCPU × $0.000018 + 16 GiB × $0.000002 per
  second, about $0.37 an hour, before the free tier), a short clone costs about
  $0.05 and a 4883-character clone about $0.96. A single-task clone holds one of the
  `voice_job_max_concurrent` slots for its whole run.

**Limits derived from them:**
- The API's time model is `voice_clone_startup_seconds = 210` plus
  `voice_clone_seconds_per_char = 1.9`, plus `voice_clone_transcribe_seconds =
  40` without a `sampleTranscript`. These values are the top of the measured
  ranges. `estimatedTime` in the 202 response comes from this model.
- The worker stops itself at `VOICE_JOB_DEADLINE_SECONDS` = 10800 − 300 =
  10500 s and publishes `failed` with a `TimeoutError:` message.
- The API rejects, with a 400, any text whose estimate is over 90% of that
  deadline. That works out to **about 4860 characters with a
  `sampleTranscript`, and 4840 without one**. So the full 5000-character schema
  maximum does not fit in one task; longer texts are split (next section).

## Long clones split across CPU tasks (#52)

A long text is split into parts that run in parallel, as tasks of one Cloud
Run job execution. The wait drops to about one part's time, and the full
5000-character schema maximum fits under the task timeout.

**How it works:**
1. The API estimates the clone with the single-task time model above. If the
   estimate is over `voice_split_threshold_seconds` (1800 s, about 840
   characters), or the text is over the single-task limit, it splits the text
   at sentence ends into `partTexts`. It uses enough parts to keep each near
   `voice_split_target_seconds` (1200 s of generation), up to
   `voice_split_max_parts` (4).
2. The dispatcher starts one execution with `taskCount` set to the number of
   parts. A split clone holds one slot per task, so `voice_job_max_concurrent`
   (now 4) caps CPU tasks, not clones. A clone wider than the free slots waits,
   unless nothing else is running.
3. Each task reads `CLOUD_RUN_TASK_INDEX`, claims that part in Firestore
   (`partClaims`), and clones its part. It uploads
   `voice_results/<job>-part<i>.wav` and publishes `partCompleted`. Then it
   records the file in `partOutputs` in a transaction.
4. The task that records the last part is elected once (`assembledBy`). It
   joins the parts with the same 0.15 s crossfade F5-TTS uses between its own
   batches, uploads the result and publishes `completed`. The other tasks exit
   without a terminal event.
5. A failed part fails the whole job. `max_retries` stays 0, and a part is
   claimed only once.

**Progress:**
- Every event from a split clone carries `part`, and `seq` counts per part.
- The API keeps each part's stage and progress in `parts.<i>`.
- The job's `progress` is `{stage, current: finished parts, total: parts}`.
- `GET /jobs/:id` returns `parts`: one entry per part, with its own stage and
  chunk counts.
- The status is `uploading` only once every part is done and the result is
  being joined.

**What it costs:** with the measured model, generation time is the same, and
each extra part pays the fixed start-up again (about 210 s).

| Text | Parts | Estimated wait | Single task | CPU time | Cost at $0.37/h |
|---:|---:|---:|---:|---:|---:|
| 900 chars | 2 | 20 min | 32 min | 36 min | $0.22 |
| 2500 chars | 4 | 27 min | 83 min | 94 min | $0.58 |
| 5000 chars | 4 | 50 min | rejected (162 min, over the limit) | 173 min | $1.07 |

Each part's estimate allows for parts up to 15% longer than average, because
parts end at sentence boundaries. Set `voice_split_max_parts = 1` to turn
splitting off; the single-task limit then applies again.

## GPU clones on Vertex AI (#52)

Kept in reserve and **off by default** (`voice_gpu_enabled = false`). In
us-central1, L4 capacity was the problem. Scale-up from zero took 232 s when
it worked, and 4 of 6 deployment attempts failed with stockouts (results on
#52). Splitting on CPU is the default for long clones until GPUs are easier
to get.

When it is on, a clone whose single-task CPU estimate is over
`voice_gpu_threshold_seconds` goes to the GPU instead of being split. The
Cloud Run job still claims the job, heartbeats, publishes events and enforces
the deadline, and sends generation to the endpoint.

To switch it on:
1. Apply with `voice_gpu_enabled = true`. This creates the endpoint's service
   account and permissions.
2. Run `bash infrastructure/gcp/scripts/vertex-gpu-endpoint.sh <image-tag>`.
   It creates the scale-to-zero endpoint on one L4 and prints the predict URL.
3. Set `voice_gpu_predict_url` to that URL and apply again. This turns routing
   on.

To switch it off, set `voice_gpu_enabled = false` and apply. Undeploy the
endpoint if it should not hold anything. At zero replicas it costs nothing.

## Model licences

The F5-TTS checkpoint (`SWivid/F5-TTS`, `F5TTS_v1_Base`) is licensed **CC-BY-NC-4.0 (non-commercial)**. The Vocos vocoder and Whisper turbo are MIT. Check that non-commercial use is acceptable before deploying these weights; see `apps/voice-inference/models.json` for the pinned sources.

## Release and deploy (#50)

Nothing large is built or uploaded from a local machine. A merge to `main`
deploys like this:

1. The release job in `.github/workflows/build-test-common.yml` (`nx release`,
   alpha track, as the `echoforge-bot` GitHub App) tags `vX.Y.Z-alpha.N` when
   the merged commits include a `feat` or `fix`. Other merges (docs, chores)
   create no tag and deploy nothing.
2. The tag push starts the Cloud Build trigger `echoforge-release-deploy`, which
   runs [`cloudbuild.yaml`](../../cloudbuild.yaml) as `echoforge-deploy-sa`:
   - builds `backend-api` and `voice-inference` in GCP and pushes both tagged
     with the release (`v0.1.0-alpha.1`), the commit SHA and `latest` (the
     voice-inference build reuses the previous image's layers);
   - stages the model files if `models.json`'s `bucketPrefix` is new (below);
   - runs `terraform plan` and `apply` with `-var image_tag=<release>`.
3. The trigger reports a check on the tagged commit. A failed build, staging
   step or plan stops before `apply`, so the previous release keeps running.

Changing the job's image only affects new executions; clones already running
finish on the old image.

**Every plan or apply names the release.** `image_tag` has no default and
rejects `latest`, so a plan can't roll the services back by accident:

```bash
cd infrastructure/gcp
terraform init            # state is in gs://echoforge-tfstate-bf08ed2d
terraform plan -var image_tag="$(terraform output -raw image_tag)"
```

### Roll back

Run the manual deploy below from the older tag (`git checkout v0.1.0-alpha.0`).
It rebuilds that tag's images and applies that tag's Terraform. To roll back
only the images, without rebuilding, apply with the older tag from the current
checkout: `terraform apply -var image_tag=v0.1.0-alpha.0`.

### Manual deploy (CI down)

`npx nx run backend-api:deploy -c gcp --tag=<tag>` uploads the checkout (minus
`.gcloudignore`, a few MB) and runs the same `cloudbuild.yaml` in Cloud Build as
`echoforge-deploy-sa`. Images are tagged with `<tag>`; use the release tag you
have checked out. It needs `roles/cloudbuild.builds.editor` and
`roles/iam.serviceAccountUser` on the deploy account.

### New model files

Model files live under `gs://<models bucket>/<bucketPrefix>`, with
`bucketPrefix` in `apps/voice-inference/models.json`. When the pinned files
change, also change `bucketPrefix` (e.g. `models/v1` to `models/v2`). The next
deploy stages the files under the new prefix in Cloud Build (about 3 GB from
Hugging Face, once), writes a `_STAGED` marker, and only then applies the job
with the new `MODEL_BUCKET`. Deploys with an already-staged prefix skip the
step. The old prefix stays until it's deleted by hand.

### Deploy service account

`echoforge-deploy-sa` (`ci.tf`) holds the roles Terraform needs to manage this
configuration, including project IAM, service accounts, custom roles and Secret
Manager secrets/versions with their IAM (`roles/secretmanager.admin`). That
makes it effectively a project admin: only the trigger and maintainers use it,
and no key exists for it. GitHub Actions doesn't call GCP at all (Cloud Build
reads the repository through its own GitHub connection), so no Workload
Identity Federation or JSON key is needed in GitHub.

### One-time setup

Already done for `echoforge-494507`; for a new project:

1. **State bucket.** Comment out `backend "gcs"` in `versions.tf`, then
   `terraform init && terraform apply -var image_tag=<tag> -target=google_storage_bucket.tf_state -target=google_storage_bucket.models -target=google_service_account.deploy_sa -target=google_project_iam_member.deploy_sa`.
   Restore the backend block, set its bucket to `terraform output -raw tf_state_bucket`,
   and run `terraform init -migrate-state`, then
   `terraform apply -refresh-only -var image_tag=<tag>` to record the outputs
   the pipeline reads. `terraform plan` must then show no changes other than
   the image tag.
2. **GitHub connection.** In the console, Cloud Build > Repositories (2nd gen) >
   Create host connection, GitHub, region `us-central1`, named `github`.
   Authorise it and install the Google Cloud Build GitHub App on
   `Aja-s-Org/EchoForge` only. This can't be done in Terraform (it's an OAuth
   grant).
3. Set `cloudbuild_github_connection = "github"` in `terraform.tfvars` and deploy
   (manually, or by releasing). That links the repository and creates the trigger.
4. **Models.** The models bucket exists after step 1, so the first deploy
   stages the models before the job uses them; no separate step is needed.
   The Artifact Registry repository `echoforge-repo` is not in Terraform and
   must exist.
5. **Secrets.** The Secret Manager API and the secrets are created by
   Terraform; the signing key and the first service API key need no setup.
   Existing API clients need a key from `terraform output -raw service_api_key`
   (or one added to `<app_name>-api-keys`). With the default
   `web_session_require_turnstile = true`, web sessions stay off (503) until a
   Turnstile version is added and `turnstile_enabled = true`, as described in
   the web sessions section.

## Sizing and idle cost

- **backend-api:** scales from zero by default (`min_instance_count = 0`) with
  a small ceiling of 3 instances to absorb request or push-retry floods, and
  `cpu_idle = true`, so CPU is billed only while a request is being handled.
  Pub/Sub pushes and the Scheduler sweep wake it via OIDC-protected internal
  routes; jobs never depend on API background work. In-process cleanup is off
  on GCP (`VOICE_CLEANUP_ENABLED=false`): Firestore TTL and the samples bucket
  lifecycle are the real retention mechanism. Admin metrics are held in memory,
  so they reset on scale-to-zero and differ across instances.
- **voice-clone job:** 4 vCPU and 16 GiB by default (`voice_inference_cpu`,
  `voice_inference_memory`), `TORCH_NUM_THREADS=4` so PyTorch does not see the
  host's 6–8 cores, one F5-TTS chunk at a time, a 3-hour task timeout
  (`voice_job_task_timeout_seconds`) and `max_retries = 0` (a retry would find
  the Firestore claim taken). Each execution runs as `echoforge-voice-clone-sa`,
  which gets only model/sample read access, sample object creation, Firestore
  access and publish rights on `job-events`. The job copies the models bucket
  into `/models` at startup with `MODEL_BUCKET`; the worker also works with a
  read-only mount when `MODEL_BUCKET` is unset, but #43 kept the faster copy
  path.

  See [Clone time by text length](#clone-time-by-text-length-35) for the
  measured clone times and the limits the API derives from them.
- **Idle cost:** there is no always-on Cloud Run service or reserved instance.
  The every-minute Scheduler sweep wakes the API, so an instance usually
  exists, but `cpu_idle = true` throttles CPU between requests: only request
  time is billable (about 1,440 short requests/day, effectively free). For the
  idle check, look for no billable instance time when idle via
  `billable_instance_time`, not instance count. The remaining cost is object
  storage (the ~3 GB models bucket plus samples kept for one day) and any
  Firestore/Pub/Sub operations.

## Teardown

Everything in this configuration can be destroyed except the Terraform state
bucket and the random suffix in its name, which stay so a later `terraform
apply` recreates the deployment with the same backend. From a checkout of
`main`, signed in with an account that owns the project:

```bash
terraform init
terraform state list \
  | grep -vE '^(google_storage_bucket\.tf_state|random_id\.bucket_suffix|data\.)' \
  | sed 's/^/-target=/' | xargs terraform destroy -var image_tag=teardown
```

`deletion_policy = "DELETE"` on the Firestore database makes the destroy delete
it and every job and session record. These are not in Terraform and are
removed by hand: the Artifact Registry repository `echoforge-repo` (the images),
any Vertex AI endpoints and models from GPU tests (#52), the
`<project>_cloudbuild` source bucket, and the Hosting content
(`firebase hosting:disable`). Firebase stays added to the project and the
default Hosting site can't be deleted; both are free.

Turn CI/CD off first (see the root README), so a merge can't release into a
half-deleted project. To bring it back, recreate `echoforge-repo`, turn
releases on, and release; the first deploy stages the models again.
