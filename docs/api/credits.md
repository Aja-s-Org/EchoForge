# Credits

Clones from the web app are paid for in minutes of audio. One credit is one minute of generated speech. Credits are AWS only, like [accounts](./accounts) and [history](./history). Clients that use an API key never use credits.

| Who                                                               | Allowance                                             | Resets                                                                 |
| ----------------------------------------------------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------- |
| Logged-in user                                                    | 15 minutes a day                                      | 00:00 UTC                                                              |
| Anonymous visitor (web session)                                   | 5 minutes, shared by all tabs on the same IP that day | The IP's share resets at 00:00 UTC. A tab's own 5 minutes do not reset |
| API key                                                           | No credits                                            |                                                                        |
| Admin ([#117](https://github.com/Aja-s-Org/EchoForge/issues/117)) | Unlimited: usage is recorded but never refused        |                                                                        |

An anonymous visitor can listen to their clones in the page but can't download them. After signing up or logging in, the tab's clones move to the account, appear in [clone history](./history) and can be downloaded.

## How a clone is charged

1. **Reserve.** `POST /voice/clone` estimates the length of the audio as `ceil(characters × 0.094 / speed)` seconds, at least 1 second. If that estimate is more than the balance left, the clone is refused with `402`. Otherwise the estimate is reserved in the same store transaction that creates the job.
2. **Settle.** When the clone completes, the charge becomes the real length of the audio in whole seconds, rounded up. The worker reports it as `durationMs` on the `completed` event. A completed clone with no reported length keeps the reservation as its charge.
3. **Refund.** A clone that fails or times out, or that is deleted before it finishes, gives back its whole reservation.

Settling and refunding happen exactly once per clone, in the same transaction as the write that ends the job. If the worker had to write its result straight to the store, the every-minute sweep settles that clone.

The balance can go slightly over the allowance when a clone runs longer than estimated. The next clone is then refused until the reset.

### Refused clones {#insufficient-credits}

```json
{
  "statusCode": 402,
  "code": "InsufficientCredits",
  "message": "This clone needs about 2.5 min of audio, but you have 1.5 min of free audio left. Sign up or log in for 15 free minutes a day.",
  "estimateSeconds": 150,
  "scope": "anonymous",
  "unlimited": false,
  "allowanceSeconds": 300,
  "usedSeconds": 210,
  "remainingSeconds": 90,
  "resetsAt": "2026-12-07T00:00:00.000Z"
}
```

A shorter script may still fit.

## GET /voice/credits {#get-voice-credits}

The caller's balance. Send the web token, and the ID token in `X-Account-Token` when logged in. An API key gets `{ "scope": "service", "unlimited": true }`. The web app only asks once the tab has a web session, so a page view doesn't open one.

```http
GET /api/voice/credits
Authorization: Bearer <web token>
X-Account-Token: <Cognito ID token>
```

```json
{
  "scope": "account",
  "unlimited": false,
  "allowanceSeconds": 900,
  "usedSeconds": 330,
  "remainingSeconds": 570,
  "resetsAt": "2026-12-07T00:00:00.000Z"
}
```

| Field                                                 | Notes                                                                                                               |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `scope`                                               | `account`, `anonymous` or `service`                                                                                 |
| `unlimited`                                           | `true` for API keys and unlimited accounts. An unlimited account still reports `usedSeconds`                        |
| `allowanceSeconds`, `usedSeconds`, `remainingSeconds` | For an anonymous visitor, these come from whichever is tighter: the tab's own 5 minutes or its IP's share for today |
| `resetsAt`                                            | The next 00:00 UTC                                                                                                  |

| Status | When                                                                                 |
| ------ | ------------------------------------------------------------------------------------ |
| `200`  | The balance                                                                          |
| `401`  | No valid credential, or an invalid `X-Account-Token` (`code: "AccountTokenInvalid"`) |
| `501`  | Credits are off, or this deployment can't keep them (GCP)                            |

## Listen-only results {#listen-only}

For a clone from an anonymous web session:

- `GET /voice/jobs/:jobId` returns `downloadable: false` and, once the clone completes, a `playbackUrl` (with `playbackExpiresAt`) instead of `downloadUrl`. The link plays the audio in the page (`Content-Disposition: inline`) and expires after 5 minutes.
- `GET /voice/results/:jobId` returns `403` with `code: "SignUpToDownload"`.
- `GET /voice/results/:jobId/playback` returns a fresh `{ playbackUrl, expiresAt }`.

A clone can be downloaded when the request uses an API key, or when its `X-Account-Token` belongs to the account that owns the clone. A logged-in user's own clones are always downloadable. With `VOICE_CREDITS_ENABLED=false` every clone is downloadable, as before.

This stops casual downloads, but someone who saves a playback link can still keep the audio.

## POST /voice/history/claim {#post-voice-history-claim}

Moves a tab's anonymous clones to the logged-in account. The web app calls it right after logging in, and again on every load while logged in.

```http
POST /api/voice/history/claim
Authorization: Bearer <Cognito ID token>
Content-Type: application/json

{ "webSessionToken": "<web token>" }
```

```json
{ "claimedJobs": 2, "transferredSeconds": 95 }
```

The web token proves the tab. It is accepted up to the refresh grace period after it expires. A claim does three things:

- It gives each of the session's clones to the account. The clone becomes downloadable, shows up in history and keeps its record for 30 days from when it was started.
- It adds the minutes the session used to the account's balance for today. Signing up doesn't give a visitor another 5 minutes on top of 15.
- It moves a reservation that is still open to the account, so a clone that's still running settles against the account.

A session can be claimed by one account only. Claiming it again for the same account is harmless: `transferredSeconds` is then `0`, and any clones still without an owner are picked up.

| Status | When                                                         |
| ------ | ------------------------------------------------------------ |
| `200`  | Claimed, or nothing to claim                                 |
| `400`  | Missing `webSessionToken`                                    |
| `401`  | No valid ID token, or a web token that is invalid or too old |
| `409`  | Another account already claimed this session                 |
| `501`  | Credits are off, or this deployment can't keep them (GCP)    |

## How it is stored

Balances live in the DynamoDB jobs table as internal items, which never appear in job lists:

| Item                                | Holds                                                                  |
| ----------------------------------- | ---------------------------------------------------------------------- |
| `__credits:user:<sub>:<YYYY-MM-DD>` | An account's seconds used that UTC day                                 |
| `__credits:session:<sid>`           | A tab's seconds used, plus `claimedBy` once claimed                    |
| `__credits:ip:<ip>:<YYYY-MM-DD>`    | Seconds used that day by every anonymous tab on the IP                 |
| `__hold:<jobId>`                    | An open reservation: the seconds and the balances they were taken from |

A clone's reservation is checked with a condition on each balance (`used <= allowance - estimate`) in the job's create transaction, so parallel clones from many tabs can't spend more than the allowance. Settling deletes the hold, conditioned on its version, in the same transaction that ends the job. The holds carry a status that the existing status index covers, so the sweep finds unsettled holds with a `Query` instead of a scan. Balances expire through the table's TTL a few days after their day ends. No new table, index or scheduled job is needed.

The job records `credits.reservedSeconds`, `credits.chargedSeconds` once settled, and `audioDurationMs`. History shows the charge as `minutesCharged`.
