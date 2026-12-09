# Endpoints

Every public route, grouped by what it's for. Paths are relative to `/api`. For the order to call them in, see [Clone a voice](./clone-a-voice).

| Route | Credential |
|---|---|
| [`POST /web/session`](#post-web-session) | Turnstile token |
| [`POST /web/session/refresh`](#post-web-session-refresh) | Web token in the body |
| [`POST /voice/request-upload`](#post-voice-request-upload) | API key or web token |
| [`POST /voice/clone`](#post-voice-clone) | API key or web token |
| [`POST /voice/enhance`](#post-voice-enhance) | API key or web token |
| [`GET /voice/enhance/estimate`](#get-voice-enhance-estimate) | API key or web token |
| [`GET /voice/jobs/{jobId}`](#get-voice-jobs-jobid) | API key or web token |
| [`GET /voice/results/{jobId}`](#get-voice-results-jobid) | API key or web token |
| [`GET /voice/results/{jobId}/playback`](#get-voice-results-jobid-playback) | API key or web token |
| [`GET /voice/results/{jobId}/original/playback`](#get-voice-results-jobid-original-playback) | API key or web token |
| [`GET /voice/credits`](./credits#get-voice-credits) | API key or web token |
| [`POST /voice/clone-with-upload`](#post-voice-clone-with-upload) | API key |
| [`POST /voice/process`](#post-voice-process) | None (legacy) |
| [`GET /voice/history`](./history#get-voice-history) | Account ID token |
| [`DELETE /voice/history/{jobId}`](./history#delete-voice-history-jobid) | Account ID token |
| [`POST /voice/history/claim`](./credits#post-voice-history-claim) | Account ID token, plus the web token in the body |
| [`PATCH /account/profile`](./accounts#settings) | Account ID and access tokens |
| [`POST /account/email`](./accounts#settings) | Account ID and access tokens |
| [`POST /account/email/verify`](./accounts#settings) | Account ID and access tokens |
| [`DELETE /account`](./accounts#delete-account) | Account ID and access tokens |
| [`/voice/admin/users`, `/usage`, `/clones`](./admin#account-tools) | Admin account's ID token |
| [`/voice/admin/metrics`, `/performance`, `/queue-stats`, `/alerts`](./admin#admin-routes) | `sk_` service key or admin account's ID token |
| [`/voice/admin/jobs`](./admin#admin-routes) | `sk_` service key only (returns job text) |

Admin routes are on [their own page](./admin), with what an admin account may do (#117). The account routes (`/auth/*`) are described in [Accounts](./accounts).

## Web sessions

### POST /web/session

Creates a browser session. [Details](./web-sessions#_1-create-a-session).

| Body field | Type | Notes |
|---|---|---|
| `turnstileToken` | string | From the Cloudflare Turnstile widget |

| Status | When |
|---|---|
| `201` | `{ "token", "expiresAt" }` |
| `403` | Turnstile rejected the token |
| `429` | More than `WEB_SESSION_MAX_CREATES_PER_IP_PER_HOUR` sessions from this IP. An admin's ID token in `X-Account-Token` lifts this limit (#117) |
| `503` | No signing key, or Turnstile required but not configured |

### POST /web/session/refresh

Issues a new token for the same session. [Details](./web-sessions#_2-refresh-the-token).

| Body field | Type | Notes |
|---|---|---|
| `token` | string | The current web token, even if it expired within the grace period |

| Status | When |
|---|---|
| `201` | `{ "token", "expiresAt" }` |
| `401` | Expired past the grace period, past `maxExp`, or the session is gone |
| `503` | No signing key configured |

## Voice

### POST /voice/request-upload

Returns a presigned URL to upload a sample to. [Details](./clone-a-voice#_1-ask-for-an-upload-url).

| Body field | Type | Notes |
|---|---|---|
| `fileName` | string | The original file name. No `..` or null bytes |
| `contentType` | string | `audio/wav`, `audio/x-wav`, `audio/flac`, `audio/x-flac`, `audio/mpeg` or `audio/ogg` |

| Status | When |
|---|---|
| `201` | `{ uploadUrl, fileName, method: "POST", uploadFields, expiresAt }` |
| `400` | Bad file name or content type |
| `401` | No valid credential |

### POST /voice/clone

Queues a clone from an uploaded sample. [Details](./clone-a-voice#_3-queue-the-clone).

| Body field | Type | Required | Notes |
|---|---|---|---|
| `voiceSampleFile` | string | yes | `fileName` from `request-upload` |
| `transcription` | string | yes | 1 to 5000 characters, less if the deployment has a time limit |
| `language` | string | no | `ar`, `da`, `de`, `el`, `en` (default), `es`, `fi`, `fr`, `he`, `hi`, `it`, `ko`, `ms`, `nl`, `no`, `pl`, `pt`, `ru`, `sv`, `sw`, `tr` or `zh` |
| `expressiveness` | number | no | `0.25` to `2.0`, default `0.5` |
| `pacing` | number | no | `0` to `1.0`, default `0.5` |
| `speed` | number | no | `0.5` to `2.0`; ignored since #121 |
| `sampleTranscript` | string | no | Ignored since #121 |
| `sampleCleanup` | string | no | `off` (default) or `denoise`; cleans the reference sample before conditioning (#163) |
| `sampleDurationSeconds` | number | when cleanup is `denoise` | Client-measured duration used for the quote; the worker processes up to ten actual seconds from the file |
| `voiceConsent` | object | web token, except admins | `{ "accepted": true, "version": "consent-v1" }`: the [voice-consent attestation](./clone-a-voice#voice-consent). API-key clients and admins are exempt; the key holder is responsible for consent |

With a web token, an optional `X-Account-Token: <Cognito ID token>` header saves the clone to that account's [history](./history) and keeps its record for 30 days. API-key requests ignore the header.
Cleanup denoises, trims silence and normalises the first ten seconds with DeepFilterNet3. It adds `ceil(min(sampleDurationSeconds, 10) × 0.25)` credit seconds (at least one when enabled) and five seconds to the CPU clone estimate ([measured on AWS](/performance/sample-cleanup#time)). The uploaded original is kept unchanged.

| Status | When |
|---|---|
| `202` | `{ jobId, status: "queued", estimatedTime }`; cleanup time is included when requested |
| `400` | Invalid body, or text too long to clone in time. With a web token (not an admin): `voiceConsent` missing, malformed or not accepted (`code: "VoiceConsentRequired"`), or a missing, non-string or old version (`code: "VoiceConsentOutdated"`); both carry `currentVersion` |
| `401` | No valid credential, or an `X-Account-Token` that is not a valid ID token (`code: "AccountTokenInvalid"`) |
| `404` | Web token, and the sample belongs to another session |
| `402` | Web token, and the clone plus any cleanup fee exceed the [credits](./credits#insufficient-credits) left (`code: "InsufficientCredits"`) |
| `413` | Sample over `VOICE_SAMPLE_MAX_BYTES` |
| `422` | Sample missing, empty, or the wrong stored type |
| `429` | IP or web-session limit reached |

### POST /voice/enhance {#post-voice-enhance}

Queues an [enhancement](./enhance) of an uploaded recording (#162). Same credentials and `X-Account-Token` handling as `POST /voice/clone`; no `voiceConsent`.

| Body field | Type | Required | Notes |
|---|---|---|---|
| `audioFile` | string | yes | `fileName` from `request-upload` |
| `durationSeconds` | number | yes | The recording's length in seconds; credits are reserved from it |
| `mode` | string | no | `denoise` (default), `strong_denoise`, `remove_music` or `restore` |
| `sampleRate` | number | no | `16000`, `22050`, `24000`, `44100` or `48000` (default); `remove_music` and `restore` run internally at 44.1 kHz |
| `outputFormat` | string | no | `wav` (default) |

| Status | When |
|---|---|
| `202` | `{ jobId, status: "queued", estimatedTime, creditSeconds }` |
| `400` | Invalid body, or a recording longer than the deployment enhances |
| `401` | No valid credential, or an invalid `X-Account-Token` |
| `402` | Web token, and the job's credits are more than those left (`code: "InsufficientCredits"`) |
| `404` | Web token, and the recording belongs to another session |
| `413` | Recording over `VOICE_SAMPLE_MAX_BYTES` (50 MB by default; the upload itself is refused at that size too) |
| `422` | Recording missing, empty, or the wrong stored type |
| `429` | Web-session limit reached (shared with clones) |

A recording must be within both the size limit and `maxDurationSeconds` (defaults: one hour for `denoise`, about eight minutes for `strong_denoise`, five minutes for `remove_music`, and 2.5 minutes for `restore`). Long recordings need a compressed format such as MP3; see [Enhance a recording](./enhance#_1-upload-the-recording).

### GET /voice/enhance/estimate {#get-voice-enhance-estimate}

`?mode=denoise&durationSeconds=93.4`: what an enhancement of a recording this long would take and cost, `{ mode, durationSeconds, estimatedSeconds, creditSeconds, creditRate, maxDurationSeconds, backend }`. [Details](./enhance#_2-check-the-estimate-optional). `400` for an unknown mode or a duration that isn't positive.

### GET /voice/jobs/:jobId {#get-voice-jobs-jobid}

Reads a job's status. [Details](./clone-a-voice#_4-poll-the-job).

| Status | When |
|---|---|
| `200` | The job: `jobId`, `status`, `progress`, `createdAt`, `downloadable`, and when finished `completedAt` with `downloadUrl` and `expiresAt` (or, [listen-only](./credits#listen-only), `playbackUrl` and `playbackExpiresAt`), or `error`. A web clone also has `credits`; a cleaned clone has `sampleCleanup`. An [enhancement](./enhance#_4-poll-and-download) also has `kind: "enhance"`, `enhancement` and `originalPlaybackUrl` |
| `401` | No valid credential, or an invalid `X-Account-Token` |
| `404` | No such job, or (web token) another session's job |

`progress` is how far along the clone is, from 0 to 100, worked out across every part of a split clone (start-up to 10, generation to 90, then saving); a failed job has none. With a web token, `error` is a short friendly message and nothing about parts is returned. With an API key, the response also has `parts` (each part's stage and chunk counts), `progressDetail` (the job's raw stage progress) and the worker's raw `error`, for debugging. See [What users see](/performance/#what-users-see). `credits` holds `reservedSeconds` and, once the clone has finished, `chargedSeconds`. Send `X-Account-Token` when logged in so the account's own clones come back downloadable.

### GET /voice/results/:jobId {#get-voice-results-jobid}

Returns a fresh signed download link. [Details](./clone-a-voice#_5-download-the-result).

| Status | When |
|---|---|
| `200` | `{ downloadUrl, expiresAt }`, valid for 15 minutes |
| `400` | The job hasn't completed |
| `401` | No valid credential, or an invalid `X-Account-Token` |
| `403` | An anonymous visitor's clone: listen only until they sign up or log in (`code: "SignUpToDownload"`, see [credits](./credits#listen-only)) |
| `404` | No such job, or (web token) another session's job |
| `410` | A logged-in user's clone whose audio is past its 24 hours ([history](./history#retention)) |
| `503` | Signing temporarily unavailable |

### GET /voice/results/:jobId/playback {#get-voice-results-jobid-playback}

Returns a fresh signed link that plays the result in the page: `{ playbackUrl, expiresAt }`, valid for 5 minutes, served `inline`. Works for every clone, including listen-only ones. Same `400`, `401`, `404`, `410` and `503` as above.

### GET /voice/results/:jobId/original/playback {#get-voice-results-jobid-original-playback}

For an [enhancement](./enhance#_4-poll-and-download) job (#162): a fresh signed link that plays the recording as uploaded, `{ playbackUrl, expiresAt }`, valid for 5 minutes, served `inline`, for the before/after player. The same access rule as the result's playback link: a web token reads only its own session's jobs; an API key reads any job. Works while the job runs, too.

| Status | When |
|---|---|
| `200` | `{ playbackUrl, expiresAt }` |
| `400` | Malformed job ID |
| `401` | No valid credential |
| `404` | No such job, a clone rather than an enhancement, or (web token) another session's job |
| `410` | The upload was deleted (a day after the job was created) |
| `503` | The link could not be signed; try again |

### GET /voice/credits

The caller's minutes of audio left and when they reset. [Details](./credits#get-voice-credits).

### POST /voice/clone-with-upload

Uploads a small sample and queues the clone in one `multipart/form-data` request. API key only, so no `voiceConsent` is needed: the key holder is responsible for consent.

| Form field | Required | Notes |
|---|---|---|
| `voiceSample` | yes | The audio file, **10 MB at most**, same types as `request-upload` |
| `transcription` | yes | Up to 5000 characters |
| `language` | no | Default `en`; same list as `/voice/clone` |
| `expressiveness` | no | `0.25` to `2.0`, default `0.5`. An empty field counts as not sent |
| `pacing` | no | `0` to `1.0`, default `0.5`. An empty field counts as not sent |
| `speed` | no | `0.5` to `2.0`; ignored since #121 |
| `sampleTranscript` | no | Ignored since #121 |
| `sampleCleanup` | no | `off` (default) or `denoise` |
| `sampleDurationSeconds` | when cleanup is `denoise` | Client-measured duration used for the quote; the worker processes up to ten actual seconds |

Returns the same `202` as `/voice/clone`. The API buffers the file in memory, which is why the limit is lower; use the presigned flow for anything larger.

### POST /voice/process

Legacy. Checks that an uploaded object exists and returns `{ "status": "ok" }`. It queues nothing and needs no credential.

```json
{ "transcript": "...", "fileName": "uploads/..." }
```

New clients should call `/voice/clone`.

## Error response {#error-response}

Voice routes that pass an unexpected AWS SDK error, or any error whose message contains an ARN, return HTTP `500` with a generic body:

```json
{
  "status": "error",
  "message": "An internal error occurred while processing your request.",
  "errorCode": "INTERNAL_ERROR",
  "timestamp": "2026-12-07T18:00:00.000Z"
}
```

The API logs the underlying error for operators. It does not return the AWS message, ARN, `details`, or request context to the caller. Other validation and authentication errors keep their route-specific status and message.
