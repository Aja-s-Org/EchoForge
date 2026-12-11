# Architecture

The API never generates audio. It signs storage URLs, keeps job state, and hands each job to a short-lived worker. A job is a clone or an [enhancement](#enhancements). The worker runs as an ECS task on AWS, so nothing heavy runs between jobs.

## A clone, step by step

1. **Upload.** The client asks the API for a signed URL and uploads the sample straight to object storage.
2. **Queue.** The client calls `POST /voice/clone`. The API checks the stored sample, writes a job record, and publishes the job ID to the clone queue. It answers `202` with an estimate.
3. **Dispatch.** The API consumes the queue message, reserves capacity, and starts a worker: one task, or one per part for a split clone. At the cap, the message is retried later.
4. **Clone.** The worker claims the job, copies the models, generates the speech, and uploads the WAV. It publishes progress as ordered events and heartbeats.
5. **Record.** The API consumes the events and folds them into the job record in order. Duplicate or stale events are ignored. The client polls the job and, when it's done, asks for a signed download URL.

## Enhancements

An [enhancement](/api/enhance) is the second kind of job (`kind: "enhance"`): it cleans up an uploaded recording instead of cloning a voice. Its four modes are `denoise` (DeepFilterNet3), `strong_denoise` (MossFormer2_SE_48K), `remove_music` (Mel-Band RoFormer) and `restore` (Resemble Enhance). It takes the same path as a clone, with these differences:

- **Queue.** The client calls `POST /voice/enhance` with the recording's length and a mode. The API reserves credits from the length, not from a script, and refuses a recording longer than the mode's limit.
- **One task.** An enhancement is never split into parts.
- **Enhance.** The worker copies only the mode's own model, never Chatterbox, processes the recording in chunks so memory stays bounded, and uploads a WAV of the same length.
- **CPU or GPU.** `denoise` always runs on the CPU task. With GPU routing enabled, the three heavy modes run on the GPU task when their CPU estimate is over the threshold, when the recording is longer than the mode's CPU limit, or when a warm GPU has a free slot. A GPU job falls back to the CPU task if its recording fits the CPU limit; a longer one waits for the GPU, and fails with its credits returned if the GPU cannot start its task in time. See [GPU routing](/api/enhance#gpu-routing).

The queues, events, leases, sweep and job states below are the same for both kinds.

## Keeping clones moving

Each running task holds a short lease in its job record. The worker renews it with a heartbeat while the clone runs and, for a split job, the last part finishes the job. A periodic sweep returns stale jobs to the queue, runs provisioning/running watchdogs, and notices queue messages lost between publish and dispatch.

The dispatcher also reclaims stale dispatch slots, so a dead API instance can't hold capacity forever. The concurrency cap is per instance, not global.

## AWS

<a class="diagram" href="/EchoForge/diagrams/aws-architecture.drawio.svg" target="_blank" title="Open full size"><img src="/diagrams/aws-architecture.drawio.svg" alt="AWS architecture: CloudFront serves the web app and forwards /api to a Lambda Function URL; Lambda queues clone jobs in SQS, runs ECS clone workers, records events in DynamoDB, and EventBridge Scheduler runs the sweep"></a>

CloudFront serves the web app from a private S3 bucket and forwards `/api/*` to the API Lambda Function URL, injecting `x-cloudfront-origin-verify`. DynamoDB stores jobs and web sessions. SQS carries clone dispatch and FIFO job events; Lambda consumes them directly. EventBridge Scheduler invokes the same Lambda every minute for the sweep. Clone and enhancement workers run on ECS Fargate for CPU, or on an optional EC2 GPU capacity provider when GPU routing is enabled.

## Job states

<a class="diagram" href="/EchoForge/diagrams/job-lifecycle.drawio.svg" target="_blank" title="Open full size"><img src="/diagrams/job-lifecycle.drawio.svg" alt="Job lifecycle: queued, dispatched, running, a legacy transcribing state for older jobs, generating, uploading and completed; current Chatterbox jobs skip transcription, and any stage can fail"></a>

Only the worker's events move a job forward after `running`. That keeps a single writer for progress, and ordered queue delivery keeps the events in sequence. The job and event formats are fixed by [`docs/job-schema.json`](https://github.com/Aja-s-Org/EchoForge/blob/main/docs/job-schema.json) and [`docs/job-event-schema.json`](https://github.com/Aja-s-Org/EchoForge/blob/main/docs/job-event-schema.json), which both the TypeScript and Python code validate against.

## Why it's built this way

- **Scale to zero.** Cloning is slow and bursty. Running each clone as a short-lived job means no idle workers; the API itself only wakes for requests.
- **No large bodies through the API.** Signed URLs keep large uploads and results off the API's request path, and storage enforces the size limit.
- **At-most-once cloning.** The job claim is atomic and worker retries do not rerun a claimed clone.
- **Portable code.** The API reads plain environment variables and picks its storage, job store and launcher by setting, so the same code runs locally and on AWS.

## Web sessions

The browser gets a short-lived token from `POST /api/web/session` instead of using the API key. The token lives in page memory, is sent as a bearer token, and stays on the same tab (refreshes go through the service worker). Limits, Turnstile and cloud setup are in [AWS web sessions](/deploy/aws/web-sessions).

## Running locally

Without cloud services, the API keeps jobs in memory (`JOB_STORE=memory`) and runs each clone or enhancement in-process by calling the inference service's HTTP API (`VOICE_JOB_LAUNCHER=local`). See [Quick start](./quick-start).
