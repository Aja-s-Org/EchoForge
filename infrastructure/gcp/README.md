# EchoForge on GCP

Terraform for the GCP deployment. Voice clones run as Cloud Run jobs; the
public API only handles requests and Firestore state, so it can scale to zero.

| Resource | Purpose |
|---|---|
| `google_cloud_run_v2_service.api` (`modules/gcp_backend`) | `backend-api`, public, scales to zero; internal routes require OIDC |
| `google_cloud_run_v2_job.voice_clone` | One clone per execution with `max_retries = 0`, a 3-hour task timeout and no idle cost |
| `google_pubsub_topic.clone_jobs` | Queued job IDs, pushed to the API dispatcher |
| `google_pubsub_topic.job_events` | Ordered progress events from the worker, pushed to the API store |
| `google_cloud_scheduler_job.sweep` | Recovers expired leases and dropped messages |
| `google_firestore_database.voice_jobs` | Native Firestore `voice-jobs` collection, with a 1-day TTL on `expiresAt` |
| `google_storage_bucket.samples` | Uploaded voice samples and generated audio (deleted after 1 day) |
| `google_storage_bucket.models` | Model files each job copies at startup |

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

## Job flow

1. A public API request writes a job document to Firestore and publishes
   `{ jobId }` to `clone-jobs`.
2. Pub/Sub pushes the message to `/api/internal/clone-jobs`. The dispatcher
   claims one of `voice_job_max_concurrent` slots and launches
   `echoforge-voice-clone` with `JOB_ID` set.
3. The worker claims the document, generates the audio and publishes ordered
   `job-events`: `running` → `transcribing` → `generating` → `uploading` →
   `completed` or `failed`. (`queued` is a job status, not an event.)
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

## Model licences

The F5-TTS checkpoint (`SWivid/F5-TTS`, `F5TTS_v1_Base`) is licensed **CC-BY-NC-4.0 (non-commercial)**. The Vocos vocoder and Whisper turbo are MIT. Check that non-commercial use is acceptable before deploying these weights; see `apps/voice-inference/models.json` for the pinned sources.

## First deployment

Each job copies the models from the bucket at startup, so on the first
deployment create and fill the bucket before applying the API and the job:

```bash
cd infrastructure/gcp
terraform init

# 1. Create the models bucket
terraform apply -target=google_storage_bucket.models

# 2. Stage the pinned model files (about 3 GB from Hugging Face; needs
#    `gcloud auth application-default login` with write access to the bucket)
cd ../..
MODEL_BUCKET="$(terraform -chdir=infrastructure/gcp output -raw voice_inference_model_bucket)" \
  npx nx run voice-inference:stage-models

# 3. Build and push both images, then apply everything
npx nx run backend-api:deploy -c gcp
```

After that, `npx nx run backend-api:deploy -c gcp` builds and pushes both images
(backend-api and the voice-inference image used by the job) and applies the
Terraform. Re-run `stage-models` only when `apps/voice-inference/models.json`
changes; to switch model versions, stage under a new
`voice_inference_model_prefix` and then change the variable. Future job
executions pick it up without a service to redeploy.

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

  Measured with the real models:

  - **GCP (#31/#41), short clone with copy at startup:** about 50 s container
    start, 45 s model copy, 35 s load and 1.5 min generation; about 4 min end
    to end (297 s through the API).
  - **Locally:** 12–19 s to load once the ~3 GB is available; clone times:

  | | 4 vCPU | 8 vCPU |
  |---|---|---|
  | Clone with a sample transcript | 318 s | 229 s |
  | Clone without one (Whisper transcribes the sample) | 343 s | 250 s |
  | Peak memory | 5.6 GiB | 5.6 GiB |

  Generation runs at roughly 20× real time on 4 vCPU (14× on 8). See
  [Model access measurement](#model-access-measurement-43) for the local and GCP
  comparisons; both FUSE mounts were much slower.
- **Idle cost:** there is no always-on Cloud Run service or reserved instance.
  The every-minute Scheduler sweep wakes the API, so an instance usually
  exists, but `cpu_idle = true` throttles CPU between requests: only request
  time is billable (about 1,440 short requests/day, effectively free). For the
  idle check, look for no billable instance time when idle via
  `billable_instance_time`, not instance count. The remaining cost is object
  storage (the ~3 GB models bucket plus samples kept for one day) and any
  Firestore/Pub/Sub operations.
