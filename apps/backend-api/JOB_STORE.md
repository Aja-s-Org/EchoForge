# Voice job store

The API persists voice jobs through the `JobStore` interface in
`src/jobs/job-store.ts`. There are two implementations:

| `JOB_STORE`        | Implementation      | Use                  |
| ------------------ | ------------------- | -------------------- |
| `memory` (default) | `InMemoryJobStore`  | Local runs and tests |
| `firestore`        | `FirestoreJobStore` | GCP                  |

GCP sets `JOB_STORE=firestore`. Jobs live in the native Firestore `voice-jobs`
collection with one document per job ID. The document contract is defined in
[`docs/job-schema.json`](../../docs/job-schema.json) and validated by the
TypeScript tests. The Python worker added in #31 will use the same schema.

## Lifecycle

```text
queued → dispatched → running → transcribing/generating/uploading → completed|failed
```

`claim(jobId, ownerId)` is atomic and moves a claimable job to `running` only.
Two callers racing for the same job produce exactly one winner, so a rolling
deploy cannot process the same job twice. Terminal jobs cannot be claimed. The
current synchronous flow still uses `queued` → `running`; the queue dispatcher
will add `dispatched` in a later PR.

On startup, jobs left in `running` for longer than the inference timeout are
marked `failed` and stop counting as active work.

## Expiry

Every job has `expiresAt = createdAt + 24 hours`, matching the samples bucket
lifecycle. A Firestore TTL policy on `voice-jobs.expiresAt` deletes old
documents.

## Tests

The in-memory tests and schema validation run with the normal test command:

```bash
npx nx test backend-api
```

The Firestore tests need the Firestore emulator. Set the standard SDK variable
and run the same command:

```bash
gcloud emulators firestore start --host-port=127.0.0.1:8080
FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 npx nx test backend-api
```

Without `FIRESTORE_EMULATOR_HOST` the emulator suite is skipped. The tests
exercise create/get/update/delete, concurrent claims, running-job counts and
the one-day expiry against a real Firestore transaction.

Request text (`transcription` and `sampleTranscript`) is stored in the job
document but is never written to logs or emitted in status responses.
