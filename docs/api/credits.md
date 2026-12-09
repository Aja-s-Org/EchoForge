# Credits

Clones from the web app are paid for in minutes of audio. One credit is one minute of generated speech. Credits are AWS only, like [accounts](./accounts) and [history](./history). Clients that use an API key never use credits.

| Who                                                               | Allowance                                             | Resets                                                                 |
| ----------------------------------------------------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------- |
| Logged-in user                                                    | 15 minutes a day                                      | 00:00 UTC                                                              |
| Anonymous visitor (web session)                                   | 5 minutes, shared by all tabs on the same IP that day | The IP's share resets at 00:00 UTC. A tab's own 5 minutes do not reset |
| API key                                                           | No credits                                            |                                                                        |
| Admin ([#117](https://github.com/Aja-s-Org/EchoForge/issues/117)) | Unlimited: usage is recorded but never refused        |                                                                        |

An admin's clones still reserve and settle like anyone else's, so their minutes show in the usage figures, but the reservation has no limit. An admin can also [grant](./admin#account-tools) a user extra minutes for today, with an optional note. Grants add to that day's allowance and end at the reset.

An anonymous visitor can listen to their clones in the page but can't download them. After signing up or logging in, the tab's clones move to the account, appear in [clone history](./history) and can be downloaded.

## How a clone is charged

1. **Reserve.** `POST /voice/clone` estimates the length of the audio (see [the estimate](#estimate)). If `sampleCleanup` is `denoise`, it adds a cleanup quote of `ceil(min(sampleDurationSeconds, 10) × 0.25)` seconds, at least one. If the total exceeds the balance left, the clone is refused with `402`. The total is reserved in the same store transaction that creates the job.
2. **Settle.** When the clone completes, the speech charge becomes the real output length in whole seconds, rounded up. A cleanup clone also pays for the actual sample duration denoised at 0.25 credits per second, capped at its quote. The worker reports the sample length on the `completed` event. A completed clone without duration reports keeps the reservation as its charge.
3. **Refund.** A clone that fails or times out, or that is deleted before it finishes, gives back its whole reservation, including the cleanup fee.

Settling and refunding happen exactly once per clone, in the same transaction as the write that ends the job. If the worker had to write its result straight to the store, the every-minute sweep settles that clone.

The balance can go slightly over the allowance when a clone runs longer than estimated. The overrun is charged to the balances the reservation was taken from: for a logged-in user, the day the clone was started, even if it finishes after midnight. The next clone is then refused until the reset.

### The estimate {#estimate}

The API estimates a reservation from the exact `transcription` sent, untrimmed, with a minimum reservation of one second:

`ceil(units × 0.094 / effectiveSpeed)` seconds

- **Current observed output.** The AWS Graviton Chatterbox measurement (#158) produced about **0.05 seconds of speech per Latin character**. The reservation formula still uses its inherited **0.094 seconds per unit** estimate, so it is conservative for typical Latin text. The completed clone is charged from its actual WAV duration; any unused reservation is returned.
- **Units.** Latin, Cyrillic, Greek, Arabic and other alphabets count as 1 unit per character. CJK ideographs, kana, hangul and other syllabic characters (Yi, Ethiopic, Cherokee, Canadian syllabics and fullwidth forms) count as 3, or 0.282 reserved seconds per character. This weighting and the 0.094-second rate are historical estimates from the model used before Chatterbox; they remain in the reservation formula, not a claim about current speech duration.
- **Speed.** Chatterbox has no speed setting, so the API accepts `speed` for compatibility but ignores it and reserves as if it were `1.0`. The web app doesn't send it; use `pacing` to change delivery.
- **Very short scripts.** A text under 10 UTF-8 bytes uses an effective speed of `0.3` as a small-reservation safety margin, inherited from the earlier estimator.

The web app uses a copy of the same function to show the cost of a script before it's sent, and a test keeps the two identical. The real length can still come out a little longer (a slow speaker in the sample, long pauses). That overrun is charged as described above.

The web form shows the additional cleanup fee before submission. Only the first ten seconds are cleaned, matching the reference portion used by Chatterbox; the source upload remains unchanged.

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

## Enhancements {#enhancements}

An [enhancement](./enhance) job (#162) uses the same balances, but is charged per second of **input** recording rather than of generated speech:

1. **Rate.** Each mode has a rate in credit seconds per second of recording. `denoise` is **0.25** by default, so a minute of recording costs 15 credit seconds; set it with `VOICE_ENHANCE_DENOISE_CREDIT_RATE` (Terraform `voice_enhance_denoise_credit_rate`). `remove_music` (#169) and `restore` (#170) are **1** credit second per input second by default (`VOICE_ENHANCE_REMOVE_MUSIC_CREDIT_RATE` and `VOICE_ENHANCE_RESTORE_CREDIT_RATE`). The rate is fixed on the job when it is accepted, so changing it later doesn't alter a running job's charge.
2. **Reserve.** `POST /voice/enhance` reserves `ceil(durationSeconds × rate)` seconds, at least one, from the length the client declared. Over the balance, it is refused with `402` ("This enhancement needs …"). [`GET /voice/enhance/estimate`](./enhance#_2-check-the-estimate-optional) returns the same figure as `creditSeconds` beforehand.
3. **Settle.** When it completes, the charge becomes the recording's length as the worker measured it (the `completed` event's `durationMs`) times the same rate, rounded up to whole seconds, and at most the reservation: an enhancement is charged its measured length, never more than the quoted `creditSeconds`. The worker accepts a recording up to 5% and one second longer than declared; the extra is not charged. Unlike a clone, it never comes out over the reservation.
4. **Refund.** A failed enhancement, including one refused for being much longer than declared, gives back its whole reservation.

Settled enhancement seconds count as usage like a clone's, and the daily usage record also keeps them apart as `enhanceSeconds` ([admin usage](./admin#account-tools)).

## GET /voice/credits {#get-voice-credits}

The caller's balance. Send the web token, and the ID token in `X-Account-Token` when logged in. An API key gets `{ "scope": "service", "unlimited": true }`, and so does every caller when credits are off (`VOICE_CREDITS_ENABLED=false`): the web app then shows no balance and refuses nothing. The web app only asks once the tab has a web session, so a page view doesn't open one.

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

| Field                                                 | Notes                                                                                                                                                                           |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `scope`                                               | `account`, `anonymous` or `service`                                                                                                                                             |
| `unlimited`                                           | `true` for API keys and unlimited accounts. An unlimited account still reports `usedSeconds`                                                                                    |
| `allowanceSeconds`, `usedSeconds`, `remainingSeconds` | For an anonymous visitor, these come from whichever is tighter: the tab's own 5 minutes or its IP's share for today. For an account, `allowanceSeconds` includes today's grants |
| `grantedSeconds`                                      | Only when an admin granted extra minutes today (#117): the part of `allowanceSeconds` that came from grants                                                                     |
| `resetsAt`                                            | The next 00:00 UTC                                                                                                                                                              |

| Status | When                                                                                 |
| ------ | ------------------------------------------------------------------------------------ |
| `200`  | The balance, or `{ "scope": "service", "unlimited": true }` when credits are off     |
| `401`  | No valid credential, or an invalid `X-Account-Token` (`code: "AccountTokenInvalid"`) |
| `501`  | Credits are on, but this deployment can't keep them                               |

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
{ "claimedJobs": 2, "transferredSeconds": 95, "complete": true }
```

The web token proves the tab. It is accepted exactly when a [refresh](./web-sessions) would accept it: up to the refresh grace period after it expires, before the session's maximum age, and only while the session's record is still live (not revoked). A claim does three things:

- It gives each of the session's clones to the account. The clone becomes downloadable, shows up in history and keeps its record for 30 days from when it was started.
- It adds the minutes the session used to the account's balance for today. Signing up doesn't give a visitor another 5 minutes on top of 15.
- It moves every reservation still open on the session to the account, in the same transaction, so a clone that's still running settles against the account. The open reservations are listed on the session's balance item and read with a strongly consistent read, so a clone submitted a moment before the login is not missed.

After a claim, the session's balance takes no new reservations. A clone from that tab that was already on its way as an anonymous request is charged to the claiming account's day instead, and belongs to that account.

A session can be claimed by one account only. Claiming it again for the same account is harmless: `transferredSeconds` is then `0`, and any clones still without an owner are picked up.

The minutes and reservations move first, in one transaction. The clones are then given the account one at a time. If one can't be moved right now (a running clone keeps writing its progress, or a write fails), the claim still succeeds with `"complete": false` instead of failing. The web app then claims again after 3, 10 and 30 seconds until it's complete. It also claims once more a few seconds after a login, because a clone submitted just before logging in may not be listed for the claim yet. Any clone still missed is picked up the next time the page loads.

| Status | When                                                                                  |
| ------ | ------------------------------------------------------------------------------------- |
| `200`  | Claimed, or nothing to claim                                                          |
| `400`  | Missing `webSessionToken`                                                             |
| `401`  | No valid ID token, or a web token that is invalid, too old, or from a revoked session |
| `409`  | Another account already claimed this session                                          |
| `501`  | Credits are off, or this deployment can't keep them                                  |

## How it is stored

Balances live in the DynamoDB jobs table as internal items, which never appear in job lists:

| Item                                | Holds                                                                            |
| ----------------------------------- | -------------------------------------------------------------------------------- |
| `__credits:user:<sub>:<YYYY-MM-DD>` | An account's seconds used that UTC day                                           |
| `__credits:session:<sid>`           | A tab's seconds used, plus `claimedBy` once claimed                              |
| `__credits:ip:<ip>:<YYYY-MM-DD>`    | Seconds used that day by every anonymous tab on the IP (IPv6: per /64)           |
| `__hold:<jobId>`                    | An open reservation: the seconds and the balances they were taken from           |
| `__usage:<YYYY-MM-DD>`              | Seconds charged that day: `accountSeconds` and `anonymousSeconds` (#117)         |
| `__usage:<YYYY-MM-DD>:b00` … `:b15` | Seconds charged that day per account, `u:<sub>`, in the bucket its sub hashes to |
| `__disabled:<sub>`                  | An account an admin disabled (#117); new clones it owns are refused              |

An account's day balance also keeps `granted` (the seconds admins added) and `grants` (each with the seconds, note, admin and time; at most 50 a day). The usage items are updated in the transaction that settles a clone and expire 35 days after their day.

Per-user usage is split over 16 bucket items a day because one DynamoDB item holds at most 400 KB, about 9,000 `u:<sub>` entries: a single day item would stop every settlement once that many people cloned in one day. With 16 buckets a day holds roughly 16 × 9,000 users (less if the hash spreads them unevenly), and the totals stay on their own small item. The admin usage report reads 30 × 17 items with `BatchGetItem` instead of scanning. (One item per user per day would need a scan or a new index to find the top users, so buckets are the cheaper choice.)

A clone's reservation is checked with a condition on each balance (`used <= allowance + granted - estimate`) in the job's create transaction, so parallel clones from many tabs can't spend more than the allowance. Settling deletes the hold, conditioned on its version, in the same transaction that ends the job. The holds carry a status that the existing status index covers, so the sweep finds unsettled holds with a `Query` instead of a scan. Each balance also keeps a `holds` string set of the jobs with open reservations on it, written in the same update as the seconds, so a claim finds them without the eventually consistent job index. Day balances expire through the table's TTL a few days after their day ends. A session's balance expires a day after the longest the session could live (`WEB_SESSION_MAX_AGE_SECONDS`), so a tab's 5 minutes never reset and `claimedBy` is kept while the tab can still use the session.

IP balances are keyed by the IPv4 address, or by the /64 prefix of an IPv6 address (one subscriber usually holds a whole /64). An IPv4-mapped IPv6 address counts as its IPv4 address. The per-IP limit on creating web sessions uses the same key. No new table, index or scheduled job is needed.

The job records `credits.reservedSeconds`, `credits.chargedSeconds` once settled, and `audioDurationMs`. History shows the charge as `minutesCharged`.
