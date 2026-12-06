# Admin and internal routes

## Admin routes

The `/voice/admin/*` routes are for operators. They need an `sk_` service key, the only kind that carries these permissions. An `ek_` or `vc_` key gets `403`; a missing or invalid key, or a web token, gets `401`.

| Route                                                                    | Permission        | Returns                                                                                                      |
| ------------------------------------------------------------------------ | ----------------- | ------------------------------------------------------------------------------------------------------------ |
| <span class="method get">GET</span> `/voice/admin/metrics`               | `voice.monitor`   | Job counts and processing metrics, including `gpuFallbackJobs`                                               |
| <span class="method get">GET</span> `/voice/admin/performance`           | `voice.monitor`   | Timing and resource figures                                                                                  |
| <span class="method get">GET</span> `/voice/admin/queue-stats`           | `voice.monitor`   | Queued and running jobs                                                                                      |
| <span class="method get">GET</span> `/voice/admin/alerts`                | `voice.monitor`   | Current alert conditions                                                                                     |
| <span class="method get">GET</span> `/voice/admin/storage-usage`         | `voice.monitor`   | Estimated storage used                                                                                       |
| <span class="method get">GET</span> `/voice/admin/cleanup-stats`         | `voice.cleanup`   | What the last cleanups removed                                                                               |
| <span class="method post">POST</span> `/voice/admin/cleanup/run`         | `voice.cleanup`   | Runs a cleanup now                                                                                           |
| <span class="method post">POST</span> `/voice/admin/cleanup/job/{jobId}` | `voice.cleanup`   | Removes one job. `?deleteFiles=false` keeps its files (default `true`). `404` if the job can't be cleaned up |
| <span class="method get">GET</span> `/voice/admin/jobs`                  | `voice.list`      | Lists jobs, newest first                                                                                     |
| <span class="method get">GET</span> `/voice/admin/config/cleanup`        | `voice.configure` | The cleanup settings in force                                                                                |

`/voice/admin/jobs` takes these query parameters:

| Parameter            | Default | Notes                            |
| -------------------- | ------- | -------------------------------- |
| `status`             | all     | One job status, such as `failed` |
| `page`               | `1`     |                                  |
| `limit`              | `20`    | Jobs per page                    |
| `fromDate`, `toDate` | none    | ISO dates                        |

Every admin response has the same envelope:

```json
{
  "status": "success",
  "metrics": { "...": "..." },
  "timestamp": "2026-11-29T12:00:00.000Z"
}
```

Cleanup routes return `message` (and `stats` for a run) instead of `metrics`; the job list returns `jobs`, `total`, `page` and `limit`. Errors return `{ "status": "error", "message" }` with a `500`.

## Internal routes

These routes belong to the shelved Google Cloud deployment. On AWS the API Lambda consumes the SQS queues and the EventBridge sweep directly, so no internal HTTP route is involved.

The `/internal/*` routes are called by Google Cloud itself, not by clients. Each request must carry a Google-signed OIDC token whose audience is that exact route URL and whose identity is one of `INTERNAL_SERVICE_ACCOUNTS` (by default the Pub/Sub push and Cloud Scheduler service accounts). Anything else gets `401`.

| Route                                                        | Called by                                        | Does                                                                                                                                                     |
| ------------------------------------------------------------ | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| <span class="method post">POST</span> `/internal/clone-jobs` | Pub/Sub push from the `clone-jobs` topic         | Starts a Cloud Run job execution for the queued job. Returns `429` at the concurrency cap so Pub/Sub retries with backoff, and `503` if the launch fails |
| <span class="method post">POST</span> `/internal/job-events` | Pub/Sub push from the ordered `job-events` topic | Applies a worker's progress, completion or failure to the job                                                                                            |
| <span class="method post">POST</span> `/internal/sweep`      | Cloud Scheduler                                  | Fails jobs with expired leases or stale heartbeats and frees their slots                                                                                 |

Pub/Sub wraps the JSON payload in base64 in `message.data`. A push with an invalid payload is answered `200` with `{ "accepted": false }`, so it isn't redelivered. Job events follow [`docs/job-event-schema.json`](https://github.com/Aja-s-Org/EchoForge/blob/main/docs/job-event-schema.json).

How these fit together is shown in [Architecture](/guide/architecture).
