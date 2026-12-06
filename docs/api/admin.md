# Admin and internal routes

## Who is an admin

An admin is an account in the `admin` Cognito group (#117). The group reaches the API as the `cognito:groups` claim of the account's ID token, so there is no role table: the API reads the claim on every request. How the first admin is added is described in [Accounts](/deploy/aws/accounts#admins).

An admin:

- has no daily allowance: [credits](./credits) are never refused, and the minutes used are still recorded;
- is not held to the per-tab limits on web clones or the per-IP limit on new [web sessions](./web-sessions). The global concurrency caps still apply to everyone;
- clones without the [voice-consent attestation](./clone-a-voice#voice-consent) (#119): the web form hides the checkbox and the API accepts the clone without `voiceConsent`, so no consent record is stored on the job, only `voiceConsentExempt: "admin"`;
- can use the system routes below and the account tools in the next section, with `Authorization: Bearer <ID token>`.

`GET /auth/me` and the login responses report `admin: true` for these accounts; the web app shows its **Admin** page only then. The page is a convenience: every route checks the claim again on the server.

A user added to or removed from the group gets the change at their next login or token refresh (ID tokens last 15 minutes by default, `cognito_id_token_validity_minutes`).

In the code, `isAdmin(claims)` in `apps/backend-api/src/auth/admin-role.ts` is the one place that decides. Anything else that needs to treat admins differently (such as the voice-consent exemption in #119, checked in `VoiceController.cloneVoice`) calls it rather than reading the claim itself.

## Admin routes

The `/voice/admin/*` routes are for operators. The system routes below take an `sk_` service key or an admin's ID token. An `ek_` or `vc_` key, or a normal account's ID token, gets `403`; a missing or invalid key or token, or a web session token, gets `401`.

| Route                                                          | Permission      | Returns                                                        |
| -------------------------------------------------------------- | --------------- | -------------------------------------------------------------- |
| <span class="method get">GET</span> `/voice/admin/metrics`     | `voice.monitor` | Job counts and processing metrics, including `gpuFallbackJobs` |
| <span class="method get">GET</span> `/voice/admin/performance` | `voice.monitor` | Timing and resource figures                                    |
| <span class="method get">GET</span> `/voice/admin/queue-stats` | `voice.monitor` | Queued and running jobs                                        |
| <span class="method get">GET</span> `/voice/admin/alerts`      | `voice.monitor` | Current alert conditions                                       |
| <span class="method get">GET</span> `/voice/admin/jobs`        | `voice.list`    | Lists jobs, newest first                                       |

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

These routes read every stored job. The web app loads them only when an admin opens the System tab and never polls them.

## Account tools

These routes are for admins only (#117): they need an admin's ID token. A service key gets `403`. They are available on AWS; where the Cognito user pool or the credit store is not configured they answer `503` or `501`.

| Route                                                                   | Returns                                                                            |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| <span class="method get">GET</span> `/voice/admin/users?email=`         | `{ users }`: up to 20 accounts whose email starts with the value (case ignored)    |
| <span class="method get">GET</span> `/voice/admin/users/:sub`           | `{ user, credits?, recentClones }`: one account, today's minutes, 10 newest clones |
| <span class="method post">POST</span> `/voice/admin/users/:sub/disable` | `{ user, cancelledClones }`: disables the account and cancels its queued clones    |
| <span class="method post">POST</span> `/voice/admin/users/:sub/enable`  | `{ user }`                                                                         |
| <span class="method post">POST</span> `/voice/admin/users/:sub/credits` | Today's balance after adding minutes                                               |
| <span class="method get">GET</span> `/voice/admin/usage?days=30`        | `{ days, totals, topUsers }`: minutes of audio per UTC day                         |
| <span class="method get">GET</span> `/voice/admin/clones?limit=50`      | `{ clones }`: the newest clones from everyone                                      |
| <span class="method get">GET</span> `/voice/admin/clones/:jobId`        | One clone                                                                          |

`:sub` is the account's Cognito `sub` (a UUID). A `user` has `sub`, `email`, `name`, `status` (Cognito's, such as `CONFIRMED`), `enabled` and `createdAt`; on the detail route it also has `admin`.

**Disabling** stops new logins and signs the account out of its refresh tokens. An ID token it already holds stays valid until it expires (15 minutes by default), as with any Cognito token. Its clones that are still `queued` are marked failed with the message `Cancelled: the account was disabled by an administrator`; clones already running finish. An admin can't disable their own account (`400`).

**Credits** takes `{ "minutes": 15, "note": "Conference demo" }`. `minutes` is more than 0 and at most 1440; `note` is optional, up to 200 characters. The minutes are added to **today's** allowance (UTC) and end at the daily reset. The response is the user's balance:

```json
{
  "day": "2026-12-06",
  "unlimited": false,
  "usedSeconds": 300,
  "allowanceSeconds": 1800,
  "grantedSeconds": 900,
  "remainingSeconds": 2400,
  "resetsAt": "2026-12-07T00:00:00.000Z",
  "grants": [
    {
      "seconds": 900,
      "note": "Conference demo",
      "grantedBy": "<admin sub>",
      "at": "2026-12-06T10:00:00.000Z"
    }
  ]
}
```

An admin's own balance has `unlimited: true` and no `allowanceSeconds` or `remainingSeconds`. Grants are kept on the day's balance, so they expire with it; each grant is also logged (without the note).

**Usage** returns one entry per day, oldest first, each with `accountSeconds` (signed-in users) and `anonymousSeconds` (web visitors without a login), plus `totals` and the 10 `topUsers` (`sub`, `email` while the account exists, `seconds`). `days` is 1 to 30. The figures are the minutes charged when clones finish, kept in one small record per day for 35 days, so reading them never scans the jobs.

**Clones** lists jobs from the status index, newest first; `limit` is 1 to 100. A clone has `jobId`, `status`, `backend`, `scope` (`account`, `anonymous` or `service`), `ownerSub` for an account's clone, the timestamps, `textLength`, `parts`, `reservedSeconds`, `chargedSeconds` and `error`. The transcript is never returned.

A clone a user started with the [voice-consent attestation](./clone-a-voice#voice-consent) (#119) also has `voiceConsent`: `version`, `acceptedAt`, the `ownerSub` of a signed-in user, the `webSessionId`, and `ipHash`, a salted SHA-256 (HMAC) of the client IP. The raw IP is never stored, so it can't be shown; to check whether a known address made a clone, hash it the same way with the deployment's salt. Admin and API-key clones are exempt: they have no `voiceConsent` but `voiceConsentExempt`, `admin` or `api-key`. The admin clone page shows "Not required (admin clone)", "Not required (API key client)", or, for a clone with neither field, "None recorded (before consent was required)".

```json
"voiceConsent": {
  "version": "consent-v1",
  "acceptedAt": "2026-12-06T10:15:02.090Z",
  "ownerSub": "8f0c2f1e-…",
  "webSessionId": "a3c1…",
  "ipHash": "5d41402abc4b2a76…"
}
```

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
