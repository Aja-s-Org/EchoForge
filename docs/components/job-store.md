# Job store

The API keeps voice jobs behind the `JobStore` interface in `apps/backend-api/src/jobs/job-store.ts`.

| `JOB_STORE` | Implementation | Use |
|---|---|---|
| `memory` (default) | `InMemoryJobStore` | Local runs and tests |
| `firestore` | `FirestoreJobStore` | Google Cloud |

On Google Cloud, jobs live in the native Firestore `voice-jobs` collection, one document per job ID. The document is defined by [`docs/job-schema.json`](https://github.com/Aja-s-Org/EchoForge/blob/main/docs/job-schema.json), which both the TypeScript tests and the Python worker validate against.

## Lifecycle

```text
queued → dispatched → running → transcribing / generating / uploading → completed | failed
```

- **queued:** the API accepted the clone and published it to the `clone-jobs` topic.
- **dispatched:** `/internal/clone-jobs` started a Cloud Run job execution and took a concurrency slot with a lease.
- **running:** the worker claimed the job.

`claim(jobId, ownerId)` is atomic and only moves a claimable job to `running`. Two callers racing for the same job produce exactly one winner, so a rolling deploy can't process a job twice. Finished jobs can't be claimed.

After the claim, progress arrives as ordered events on the `job-events` topic, which `/internal/job-events` applies. The worker writes only its claim, a heartbeat every 30 seconds, and a fallback result if it can't publish its final event. The Cloud Scheduler sweep (`/internal/sweep`) fails jobs whose lease ran out or whose heartbeat went stale, and frees their slots.

## Expiry

Every job has `expiresAt = createdAt + 24 hours`, matching the samples bucket lifecycle. A Firestore TTL policy on `voice-jobs.expiresAt` deletes old documents. Firestore TTL usually runs within a day of the expiry time, so a document can outlive 24 hours by up to about another day.

## Tests

The in-memory tests and schema checks run with the normal command:

```bash
npx nx test backend-api
```

The Firestore tests need the emulator:

```bash
gcloud emulators firestore start --host-port=127.0.0.1:8080
FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 npx nx test backend-api
```

Without `FIRESTORE_EMULATOR_HOST` that suite is skipped. It covers create, get, update and delete, concurrent claims, running-job counts and the one-day expiry against real Firestore transactions.
