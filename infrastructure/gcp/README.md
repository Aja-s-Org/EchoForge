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

## Job flow

1. A public API request writes a job document to Firestore and publishes
   `{ jobId }` to `clone-jobs`.
2. Pub/Sub pushes the message to `/api/internal/clone-jobs`. The dispatcher
   claims one of `voice_job_max_concurrent` slots and launches
   `echoforge-voice-clone` with `JOB_ID` set.
3. The worker claims the document, generates the audio and publishes ordered
   `job-events` (queued → running with progress → succeeded/failed).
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

- **backend-api:** scales from zero by default (`min_instance_count = 0`), with
  no single-instance cap and `cpu_idle = true`, so CPU is billed only while a
  request is being handled. Pub/Sub pushes and the Scheduler sweep wake it via
  OIDC-protected internal routes; jobs never depend on API background work.
- **voice-clone job:** 4 vCPU and 16 GiB by default (`voice_inference_cpu`,
  `voice_inference_memory`), `TORCH_NUM_THREADS=4` so PyTorch does not see the
  host's 6–8 cores, one F5-TTS chunk at a time, a 3-hour task timeout
  (`voice_job_task_timeout_seconds`) and `max_retries = 0` (a retry would find
  the Firestore claim taken). Each execution runs as `echoforge-voice-clone-sa`,
  which gets only model/sample read access, sample object creation, Firestore
  access and publish rights on `job-events`. Models are copied from the bucket
  today; the worker also works with a read-only FUSE mount at `/models` when
  `MODEL_BUCKET` is unset. Real GCS FUSE latency is not measured here, so the
  switch from copying stays a follow-up (#43).

  Measured locally with the real models, after load (12–19 s to load once the
  ~3 GB is available; GCS copy time not measured here):

  | | 4 vCPU | 8 vCPU |
  |---|---|---|
  | Clone with a sample transcript | 318 s | 229 s |
  | Clone without one (Whisper transcribes the sample) | 343 s | 250 s |
  | Peak memory | 5.6 GiB | 5.6 GiB |

  Generation runs at roughly 20× real time on 4 vCPU (14× on 8).
- **Idle cost:** there is no always-on Cloud Run service or reserved instance.
  With no requests and no job executions, Cloud Run charges nothing; the
  remaining cost is object storage (the ~3 GB models bucket plus samples kept
  for one day) and any Firestore/Pub/Sub operations.
