# Clone history

A logged-in user can see the clones they started in the last 30 days, newest first, and delete them. History needs the DynamoDB job store, like [accounts](./accounts).

## Which clones are in it

A clone joins the history when a logged-in user starts it from the web app. The browser sends two credentials with `POST /voice/clone`:

- `Authorization: Bearer <web token>`: the tab's anonymous [web session](./web-sessions), as before. Its per-tab limits still apply.
- `X-Account-Token: <Cognito ID token>`: the bare ID token, with no `Bearer` prefix. The API verifies it like any account token and records the account's `sub` as the job's owner.

Clones a visitor started anonymously join the history when they sign up or log in: the web app then calls [`POST /voice/history/claim`](./credits#post-voice-history-claim) with the tab's web token, which gives the tab's clones to the account and unlocks their downloads.

If the header is missing, the clone is anonymous, exactly as before. If the header is present but the token is invalid or expired, the clone is refused with `401` and `code: "AccountTokenInvalid"` rather than quietly started without an owner. API-key requests ignore the header: clones started with an API key never have an owner.

The web app never falls back to an anonymous clone while the user is logged in. On `AccountTokenInvalid`, or a `401` from the history routes, it refreshes the login once and retries once. If the refresh token is refused, it logs out locally and stops with "Your login has ended, please log in again." (the user can then clone anonymously, knowingly). If the refresh fails for network or server reasons, the user stays logged in and the clone fails with "Couldn't reach the server, try again."

Not in the history yet:

- Any other user's clones. An admin view comes with the admin tools ([#117](https://github.com/Aja-s-Org/EchoForge/issues/117)).

## Retention {#retention}

| What | Kept for |
|---|---|
| The job record of a clone with an owner | 30 days after it was started |
| The job record of an anonymous or API-key clone | 24 hours, unchanged |
| The result audio | 24 hours after the clone finished, for every clone |
| The voice sample | 1 day, unchanged |

After 24 hours the entry stays, marked `audioExpired`, with no download. The API decides this from `completedAt + 24 hours`, not by asking S3. The bucket's 1-day lifecycle rule adds a day to the time the file was written and rounds up to the next midnight UTC, so the file exists for the whole window the API links to it, and listing a page costs no S3 requests. S3 may keep the object for up to a day longer, but the API no longer links to it. The same rule stops `GET /voice/jobs/:jobId` and `GET /voice/results/:jobId` from signing links for an owned clone's expired audio (`410` on `/results`).

## GET /voice/history {#get-voice-history}

```http
GET /api/voice/history?limit=20&cursor=...
Authorization: Bearer <Cognito ID token>
```

| Query | Notes |
|---|---|
| `limit` | 1 to 50, default 20 |
| `cursor` | `nextCursor` from the previous page. Opaque: pass it back unchanged |

```json
{
  "entries": [
    {
      "jobId": "4f1c…",
      "createdAt": "2026-12-06T10:15:02.114Z",
      "completedAt": "2026-12-06T10:16:40.000Z",
      "status": "completed",
      "textLength": 312,
      "firstLine": "Welcome to the show.",
      "backend": "cpu",
      "downloadUrl": "https://…",
      "downloadExpiresAt": "2026-12-06T10:31:02.000Z",
      "audioExpired": false,
      "voiceConsent": {
        "version": "consent-v1",
        "acceptedAt": "2026-12-06T10:15:02.090Z"
      }
    }
  ],
  "nextCursor": "eyJjcmVhdGVkQXQiOi…"
}
```

| Field | Notes |
|---|---|
| `status` | Any job status, including `failed` |
| `error` | For a failed clone, a short friendly message; the worker's raw error stays in logs and admin views (#132) |
| `textLength`, `firstLine` | Characters in the text, and its first non-empty line (at most 120 characters) |
| `backend` | `cpu` or `gpu`. Jobs that never recorded one ran on the CPU |
| `downloadUrl`, `downloadExpiresAt` | Only while the audio exists; the link works for 15 minutes |
| `audioExpired` | `true` for a completed clone whose audio is past its 24 hours |
| `minutesCharged` | The [credits](./credits) the clone used, in minutes to two decimals, once it has finished: the real length of the audio, or `0` for a failed clone (refunded). Absent while running, and for clones from before credits |
| `sampleCleanup` | Present when the clone denoised its reference sample: `mode: "denoise"` and the actual sample duration processed |
| `voiceConsent` | The [voice-consent attestation](./clone-a-voice#voice-consent) the user ticked for this clone: `version` and `acceptedAt`. The rest of the record (session and IP hash) is only in the [admin tools](./admin). Absent on admin clones, which are exempt, and on clones from before consent was required |

A page can hold fewer than `limit` entries and still have a `nextCursor`; keep going until `nextCursor` is absent.

| Status | When |
|---|---|
| `200` | A page of the caller's clones |
| `400` | Bad `limit`, or a cursor that is malformed or belongs to another account |
| `401` | No valid ID token |
| `501` | This deployment has no history |

## DELETE /voice/history/:jobId {#delete-voice-history-jobid}

Deletes one finished clone: its record, and its result audio if that still exists.

| Status | When |
|---|---|
| `204` | Deleted |
| `400` | `jobId` is not a 32-character hex ID |
| `401` | No valid ID token |
| `404` | No such job, or it belongs to someone else (the two look the same) |
| `409` | The clone is still running; delete it once it has finished |
| `503` | The audio could not be deleted; the entry is kept so you can try again |

Deleting an entry does not give back any of the tab's hourly clone allowance.

## How it is stored

Owned jobs carry an `ownerSub` attribute, and the DynamoDB jobs table has a global secondary index on `ownerSub` (partition key) and `createdAt` (sort key). Anonymous jobs don't have `ownerSub`, so they never enter the index. Each page comes from `Query` calls on that index, newest first (`ScanIndexForward = false`); the table is never scanned. Expired records that DynamoDB's TTL hasn't removed yet are dropped and the API keeps querying to fill the page, up to 5 `Query` rounds per request, so a short page can still carry a `nextCursor`. The cursor is the index's `LastEvaluatedKey`, encoded; the API checks it belongs to the caller before using it.

## In the web app

**History** in the header's account menu (open it from your name when logged in) opens `#/history`. It shows each clone's time, status (with the reason for a failure), first line, length, backend, optional sample-cleanup mode, and the voice consent given (for example "Consent consent-v1 given …"), a download button while the audio exists or "Audio expired" after, and a delete button that asks for confirmation. Older clones load with **Show older clones**. Visitors who aren't logged in are sent to `#/log-in`.

`#/history/<jobId>` is the same page with one clone highlighted and scrolled into view: the link in a [clone-finished email](./accounts#clone-finished-emails) (#120). If that clone isn't listed, the page says so. A visitor who isn't logged in logs in first and then lands back on it.
