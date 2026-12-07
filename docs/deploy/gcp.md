# Google Cloud

::: warning Shelved
The Google Cloud deployment is shelved as of 2026-12-06. It isn't maintained or tested, and may fall behind AWS: accounts, credits and the Chatterbox model will be AWS-only. AWS is the supported deploy target; see [AWS](/deploy/aws/).
:::

The Terraform in `infrastructure/gcp` deploys EchoForge to Google Cloud. Each voice clone runs as a Cloud Run job, so the public API only handles requests and Firestore state, and can scale to zero.

The Google Cloud deployment (project `echoforge-494507`) is torn down: nothing runs there, and `DEPLOY_TARGET` is `aws`. The Terraform and the `Deploy (GCP)` workflow stay in the repo; [Teardown › Bringing it back](./teardown#bringing-it-back) describes how to restore it.

<a class="diagram" href="/EchoForge/diagrams/gcp-architecture.drawio.svg" target="_blank" title="Open full size"><img src="/diagrams/gcp-architecture.drawio.svg" alt="Google Cloud architecture: the browser reaches the API through Firebase Hosting; the API queues jobs on Pub/Sub, a Cloud Run job does the clone and reports back through a second topic"></a>

## How a clone runs

The numbers match the diagram.

1. A public API request writes a job document to Firestore and publishes `{ jobId }` to `clone-jobs`.
2. Pub/Sub pushes the message to `/api/internal/clone-jobs`.
3. The dispatcher takes one of `voice_job_max_concurrent` slots and starts an `echoforge-voice-clone` execution with `JOB_ID` set, one task per part.
4. The worker claims the document, generates the audio, and publishes ordered `job-events`: `running` → `transcribing` → `generating` → `uploading` → `completed` or `failed`. A GPU-routed job sends `running` → `provisioning` (only while the endpoint scales up) → `generating` → `completed` or `failed`.
5. Pub/Sub pushes those events to `/api/internal/job-events`. The API applies them to Firestore atomically and frees the slot.

Clients poll the public job routes meanwhile. A clone submitted at the cap stays queued until a slot frees up, and the Scheduler sweep republishes stale work. GCP doesn't deploy the private inference HTTP service; that and the API's `VoiceInferenceService` client are only for local runs.

## Resources

| Resource                                                                  | Purpose                                                                                                                          |
| ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `google_cloud_run_v2_service.api` (`modules/gcp_backend`)                 | `backend-api`. Public, scales to zero; internal routes need OIDC                                                                 |
| `google_cloud_run_v2_job.voice_clone`                                     | One clone per execution, `max_retries = 0`, a 3-hour task timeout (the worker stops itself 5 minutes before it) and no idle cost |
| `google_pubsub_topic.clone_jobs`                                          | Queued job IDs, pushed to the API's dispatcher                                                                                   |
| `google_pubsub_topic.job_events`                                          | Ordered progress events from the worker, pushed to the API                                                                       |
| `google_cloud_scheduler_job.sweep`                                        | Recovers expired leases and dropped messages                                                                                     |
| `google_firestore_database.voice_jobs`                                    | Native Firestore `voice-jobs` collection, with a 1-day TTL on `expiresAt`                                                        |
| `google_storage_bucket.samples`                                           | Uploaded samples and generated audio, deleted after 1 day                                                                        |
| `google_storage_bucket.models`                                            | Model files each job copies at startup                                                                                           |
| `google_storage_bucket.tf_state`                                          | Terraform state, versioned and locked by the GCS backend                                                                         |
| `google_firestore_field.web_sessions_ttl`                                 | Expires per-tab session records ([Web sessions](./web-sessions))                                                                 |
| `google_secret_manager_secret` and versions                               | Signing key, API keys and the optional Turnstile secret ([Web sessions](./web-sessions))                                         |
| `random_password.web_session_signing_key`                                 | Generates the 64-character signing key. It's only ever in Secret Manager and Terraform state                                     |
| `google_secret_manager_secret_iam_member`                                 | `roles/secretmanager.secretAccessor` on each secret, for the API's service account only                                          |
| `google_iam_workload_identity_pool.github` and `echoforge-github-release` | Lets the `Deploy (GCP)` workflow start release builds without a key ([Release and deploy](./release))                            |
| `hosting.tf`                                                              | Firebase Hosting for the web app ([Web hosting](./hosting))                                                                      |
| `gpu.tf` and `scripts/vertex-gpu-endpoint.sh`                             | Optional Vertex AI L4 endpoint for long clones, off by default ([GPU](./gpu))                                                    |

## In this section

- [One-time setup](./setup) for a new project.
- [Release and deploy](./release): how a merge reaches production, rollbacks and new model files.
- [Storage and uploads](./storage): signing, CORS and retention.
- [Web sessions](./web-sessions): secrets, API keys and Turnstile.
- [Web hosting](./hosting): the browser app on Firebase Hosting.
- [GPU on Vertex AI](./gpu).
- [Sizing and cost](./cost).
- [Teardown](./teardown).

::: info Model licence and watermark
The voice-inference image runs [Chatterbox](https://github.com/resemble-ai/chatterbox) Multilingual V3 since #121. Its code and weights are **MIT**, and every clone carries the Perth watermark. The pinned sources are in `apps/voice-inference/models.json`. The shelved Google Cloud deployment was not updated for it.
:::
