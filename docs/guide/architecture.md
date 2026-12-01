# Architecture

The API never generates audio. It signs storage URLs, keeps job state, and hands each clone to a short-lived worker. On Google Cloud that worker is a Cloud Run job execution, so nothing heavy runs between clones.

<a class="diagram" href="/EchoForge/diagrams/gcp-architecture.drawio.svg" target="_blank" title="Open full size"><img src="/diagrams/gcp-architecture.drawio.svg" alt="Google Cloud architecture"></a>

## A clone, step by step

1. **Upload.** The client asks the API for a signed URL and uploads the sample straight to the samples bucket.
2. **Queue.** The client calls `POST /voice/clone`. The API checks the stored sample, writes a job to Firestore and publishes its ID to the `clone-jobs` topic. It answers `202` with an estimate.
3. **Dispatch.** Pub/Sub pushes the ID back to the API's internal dispatcher, which takes a concurrency slot and starts a Cloud Run job execution: one task, or one per part for a split clone. At the cap, the push is refused with `429` and Pub/Sub retries later.
4. **Clone.** The worker claims the job, copies the models, transcribes the sample if needed, generates the speech and uploads the WAV. It publishes progress as ordered events and heartbeats to Firestore.
5. **Record.** Pub/Sub pushes each event to the API, which applies it to the job and frees the slot at the end.
6. **Poll and download.** The client polls `GET /voice/jobs/{id}` and, once it's `completed`, downloads the WAV from a signed URL.

A Cloud Scheduler sweep runs every minute. It fails jobs whose worker stopped sending heartbeats or whose lease ran out, and republishes work whose message was lost.

## Job states

<a class="diagram" href="/EchoForge/diagrams/job-lifecycle.drawio.svg" target="_blank" title="Open full size"><img src="/diagrams/job-lifecycle.drawio.svg" alt="Job lifecycle: queued, dispatched, running, transcribing (skipped when a transcript is given), generating, uploading, completed; any stage can end in failed"></a>

Only the worker's events move a job forward after `running`. That keeps a single writer for progress, and Pub/Sub ordering by `jobId` keeps the events in sequence. The job and event formats are fixed by [`docs/job-schema.json`](https://github.com/Aja-s-Org/EchoForge/blob/main/docs/job-schema.json) and [`docs/job-event-schema.json`](https://github.com/Aja-s-Org/EchoForge/blob/main/docs/job-event-schema.json), which both the TypeScript and Python code validate against.

## Why it's built this way

- **Scale to zero.** Cloning is slow (about 20× real time on CPU) and bursty. Running each clone as a job execution means no idle workers; the API itself only wakes for requests.
- **No large bodies through the API.** Signed URLs keep 50 MB uploads and the results off the API's request path, and storage enforces the size limit.
- **At-most-once cloning.** The Firestore claim is atomic and `max_retries` is 0, so a rolling deploy or a redelivered message never runs a clone twice.
- **Portable code.** The API reads plain environment variables and picks its storage, job store and launcher by setting, so the same code runs locally, on Google Cloud, and later on AWS.

## Running locally

Without Google Cloud, the API keeps jobs in memory (`JOB_STORE=memory`) and runs each clone in-process by calling the inference service's HTTP API (`VOICE_JOB_LAUNCHER=local`). See [Quick start](./quick-start).
