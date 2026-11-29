# EchoForge on GCP

Terraform for the GCP deployment:

| Resource | Purpose |
|---|---|
| `google_cloud_run_v2_service.api` (`modules/gcp_backend`) | `backend-api`, public |
| `google_cloud_run_v2_service.inference` (`modules/gcp_voice_inference`) | `voice-inference` (F5-TTS on CPU), private: only the API's service account can call it |
| `google_cloud_run_v2_job.voice_clone` | Runs one clone per execution with `max_retries = 0`, a 3-hour task timeout and no idle cost |
| `google_pubsub_topic.job_events` | Ordered progress events from the worker; the push subscription is #32 |
| `google_firestore_database.voice_jobs` | Native Firestore `voice-jobs` collection, with a 1-day TTL on `expiresAt` |
| `google_storage_bucket.samples` | Uploaded voice samples and generated audio (deleted after 1 day) |
| `google_storage_bucket.models` | Model files the inference service copies at startup |

The API selects the Firestore store with `JOB_STORE=firestore`. Job documents
share [`docs/job-schema.json`](../../docs/job-schema.json) with the worker, and
events share [`docs/job-event-schema.json`](../../docs/job-event-schema.json).
`apps/backend-api/JOB_STORE.md` documents the local in-memory mode and the
Firestore emulator test command.

## Model licences

The F5-TTS checkpoint (`SWivid/F5-TTS`, `F5TTS_v1_Base`) is licensed **CC-BY-NC-4.0 (non-commercial)**. The Vocos vocoder and Whisper turbo are MIT. Check that non-commercial use is acceptable before deploying these weights; see `apps/voice-inference/models.json` for the pinned sources.

## First deployment

The inference service fails its startup check until the models bucket holds the model files, so on the first deployment create and fill the bucket before the services:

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

After that, `npx nx run backend-api:deploy -c gcp` builds and pushes both images and applies the Terraform. Re-run `stage-models` only when `apps/voice-inference/models.json` changes; to switch model versions without touching the running service, stage under a new `voice_inference_model_prefix` and then change the variable.

## Sizing and scaling

- **voice-inference:** 4 vCPU and 16 GiB per instance by default (`voice_inference_cpu`, `voice_inference_memory`), one clone at a time per instance, scaling from 0 to 2 instances, with a 60-minute request timeout (Cloud Run's maximum); the API waits as long. Scaling to zero means the first request after an idle period waits for a cold start: copying the models from the bucket (about 3 GB) and loading them (12–19 s locally). Set `voice_inference_min_instances = 1` to keep one warm, at the cost of paying for it continuously.

  Measured locally with the real models, generating 16 s of speech from a 5 s sample:

  | | 4 vCPU | 8 vCPU |
  |---|---|---|
  | Clone with a sample transcript | 318 s | 229 s |
  | Clone without one (Whisper transcribes the sample) | 343 s | 250 s |
  | Peak memory | 5.6 GiB | 5.6 GiB |

  CPU inference runs at roughly 20× real time on 4 vCPU (14× on 8), so a one-hour request covers about 3 minutes of generated speech. Longer texts will time out; a GPU (Cloud Run supports NVIDIA L4) would be the way to go much faster.
- **voice-clone job:** the same 4 vCPU / 16 GiB limits, `TORCH_NUM_THREADS=4` so PyTorch does not see the host's 6–8 cores, and one F5-TTS chunk at a time. The task timeout is `voice_job_task_timeout_seconds` (3 hours by default, #35). Models are copied from the bucket today; the worker also works with a read-only FUSE mount at `/models` when `MODEL_BUCKET` is unset. Real GCS FUSE latency is not measured here; the switch from copying stays a follow-up until a GCP measurement confirms it. The job uses `echoforge-voice-clone-sa`, which gets only model/sample read access, sample object creation, Firestore access and publish rights on `job-events`; the HTTP inference service keeps its own narrower identity.
- **backend-api:** exactly one instance with CPU always allocated. Jobs now live in Firestore, but the current synchronous flow still processes them in-process in the background, and background work would be throttled between requests. The single instance stays until the queue dispatcher (#32) and scale-to-zero change (#33) land.
