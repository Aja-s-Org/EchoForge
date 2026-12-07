# Job store

The API keeps voice jobs behind the `JobStore` interface in `apps/backend-api/src/jobs/job-store.ts`.

| `JOB_STORE`        | Implementation      | Use                    |
| ------------------ | ------------------- | ---------------------- |
| `memory` (default) | `InMemoryJobStore`  | Local runs and tests   |
| `dynamodb`         | `DynamoDBJobStore`  | AWS                    |
| `firestore`        | `FirestoreJobStore` | Google Cloud (shelved) |

On AWS, jobs live in the DynamoDB `echoforge-voice-jobs` table, and browser-tab sessions live in `echoforge-web-sessions`; both table names can be overridden with `DYNAMODB_TABLE` and `DYNAMODB_WEB_SESSIONS_TABLE`. On the shelved Google Cloud deployment, jobs live in the native Firestore `voice-jobs` collection. In every implementation there is one record per job ID. The record is defined by [`docs/job-schema.json`](https://github.com/Aja-s-Org/EchoForge/blob/main/docs/job-schema.json), which both the TypeScript tests and the Python worker validate against.

## Lifecycle

```text
queued → dispatched → running → transcribing / generating / uploading → completed | failed
```

- **queued:** the API accepted the clone and published it to the clone queue (SQS on AWS, the `clone-jobs` Pub/Sub topic on the shelved Google Cloud deployment).
- **dispatched:** the dispatcher started a worker (an ECS task on AWS, a Cloud Run job execution through `/internal/clone-jobs` on Google Cloud) and took a concurrency slot with a lease.
- **running:** the worker claimed the job.

`claim(jobId, ownerId)` is atomic and only moves a claimable job to `running`. Two callers racing for the same job produce exactly one winner, so a rolling deploy can't process a job twice. Finished jobs can't be claimed. DynamoDB implements this with a conditional update on the job's internal version. Both the API and worker retry a lost version conflict, then reread: a losing claim sees that another execution owns the job, and a losing split-task write sees the other task's field update.

After the claim, progress arrives as ordered events: on the FIFO job-events queue on AWS, or on the `job-events` topic, which `/internal/job-events` applies, on Google Cloud. Events are applied with the same version guard, so a late or duplicate event cannot move a job backwards or resurrect a completed one. The worker writes only its claim, a heartbeat every 30 seconds, and a fallback result if it can't publish its final event. If that fallback marks a job terminal, it releases the per-tab active count in the same DynamoDB transaction. The every-minute sweep (EventBridge Scheduler on AWS, Cloud Scheduler calling `/internal/sweep` on Google Cloud) fails jobs whose lease ran out or whose heartbeat went stale, and frees their slots. On DynamoDB, the sweep uses status/range indexes on heartbeat, lease and queued-publish time.

Since #132 a part of a split clone also writes its own heartbeat, `partHeartbeats.<i>`, with a version-guarded write so parallel parts merge their keys. `findSweepCandidates` also returns every running job (`active`, from a Query per status on `status-index`), and the sweep fails one with `failActiveJob` when an unfinished part's heartbeat is stale, a part never claimed before the dispatch lease ran out, or the job passed its hard upper limit. `failActiveJob` re-checks the rule against the record it writes, and frees the slot and refunds the credits in the same transaction. After any failure (these, `failStaleRunning`, or a `failed` event) the API stops the job's ECS tasks and deletes its files under `voice_results/<job>-`. The Firestore store doesn't implement `failActiveJob` or `active`, so the shelved Google Cloud path keeps the old rules. See [When a part fails](/performance/#when-a-part-fails).

## Web-session limits

A browser tab can keep a bounded number of queued or active jobs, and an IP can create a bounded number of sessions per hour. On DynamoDB these are not count-then-write checks. Each session/IP has a versioned counter item, and the counter update is committed in the same transaction as the new job or session. A losing request rereads the counter and sees the winner. Terminal, deleted and expired jobs release their active count, so a finished clone does not leave a tab stuck at its cap.

## Expiry

Every job has `expiresAt = createdAt + 24 hours`, matching the samples bucket lifecycle. The exception is a clone a logged-in user started from the web app: it carries `ownerSub` and keeps its record for 30 days so it can stay in the user's [clone history](/api/history), while its audio still expires with the bucket. Firestore deletes old documents with a TTL policy on `voice-jobs.expiresAt`; DynamoDB does the same with a TTL on the table's numeric `expiresAt` attribute. TTL deletion is asynchronous and can lag, so both stores also treat an item whose expiry has passed as gone when they read it.

## Clone-finished email claim

`claimNotification(jobId)` sets `notifiedAt` on a `completed` or `failed` job only if it has none, and says whether this call made the claim; `releaseNotification(jobId, claimedAt)` removes it again, only while it still holds that value. The API claims before it sends a [clone-finished email](/api/accounts#clone-finished-emails) (#120), so a redelivered stream record or a replayed event never sends a second one, and releases the claim if the send fails so a retry can send it. On DynamoDB the claim is one conditional `UpdateItem` (`attribute_not_exists(notifiedAt) AND status IN (completed, failed)`) that also bumps `_version`, so a version-guarded writer that read the job before it retries rather than writing over it; it leaves `status` alone, so its stream record never matches the terminal-transition filter. The in-memory store does the same in memory. The Firestore store doesn't implement either call, and the API then sends no emails.

## Owner history

`listOwnerJobs` pages one account's jobs, newest first, and `deleteOwnedJob` deletes a finished job only for its owner (leaving the per-tab limit counters alone). On DynamoDB the list is a `Query` on the sparse `ownerSub-createdAt-index`; only owned jobs have `ownerSub`, so nothing else enters the index. The in-memory store filters and sorts in memory. The Firestore store has no owner index and refuses both calls with `OwnerHistoryUnsupportedError`; history is AWS only.

## Credits

A web clone by an anonymous or signed-in user carries `voiceConsent` (#119): the attestation version, `acceptedAt` (an ISO string, not a date field), the `ownerSub` or `webSessionId`, and a salted `ipHash`, never the raw IP. Every store keeps it as a plain map on the job and returns a copy. An admin or API-key clone carries `voiceConsentExempt` (`admin` or `api-key`) instead; a job with neither predates #119. See [Voice consent](/api/clone-a-voice#voice-consent).

`createWebSessionJob` takes an optional credit reservation: the estimated seconds and the balances to take them from. Each balance is checked and charged in the transaction that creates the job, so parallel clones can't overspend. A `__hold:<jobId>` item records the open reservation. Every write that ends a job (`update`, `applyEvent`, the stale-job sweep through `failStaleRunning` and `failActiveJob`, `delete`, `deleteOwnedJob`) deletes the hold in the same transaction and settles the balances: the real audio length for a completed job, nothing for anything else. The hold's version condition makes that happen once. `settleTerminalCredits`, run by the sweep, settles holds whose job ended through the worker's direct fallback write or no longer exists. `claimWebSession` moves a session's used seconds and open holds to an account, then gives the session's jobs an owner. `getCreditBalances` reads balances. The Firestore store refuses the credit calls with `CreditsUnsupportedError`. See [Credits](/api/credits#how-it-is-stored) for the items.

## Tests

The in-memory tests and schema checks run with the normal command:

```bash
npx nx test backend-api
```

The Firestore tests (for the shelved Google Cloud store) need the emulator:

```bash
gcloud emulators firestore start --host-port=127.0.0.1:8080
FIRESTORE_EMULATOR_HOST=127.0.0.1:8080 npx nx test backend-api
```

Without `FIRESTORE_EMULATOR_HOST` that suite is skipped. It covers create, get, update and delete, concurrent claims, running-job counts and the one-day expiry against real Firestore transactions.

The DynamoDB tests need DynamoDB Local:

```bash
DYNAMODB_ENDPOINT=http://127.0.0.1:8000 npx nx test backend-api
cd apps/voice-inference && PYTHONPATH=src DYNAMODB_ENDPOINT=http://127.0.0.1:8000 python3 -m pytest
```

Without `DYNAMODB_ENDPOINT` those suites are skipped. CI starts DynamoDB Local as a service and sets that variable for both suites. They cover the same contract against DynamoDB, including the two-workers-racing claim, dispatch-slot counters, event ordering, per-IP and per-tab limits, concurrent split-part claims and outputs, expired reads and multi-page listings.
