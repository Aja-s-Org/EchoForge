# Voice Cloning API Documentation

All paths below are relative to `/api`. The **presigned upload flow is the
primary way** to submit samples: it keeps large files out of the API's request
body and lets cloud storage reject over-limit or wrong-type uploads before a
job is queued.

## Authentication

`POST /voice/clone`, `GET /voice/jobs/{jobId}`, `GET /voice/results/{jobId}`, and
`POST /voice/clone-with-upload` require an API key:

```http
Authorization: Bearer <api-key>
```

`ApiKey <api-key>` and an `x-api-key: <api-key>` header are also accepted; if
both headers are sent, either one being valid is enough. Only keys listed in
`ECHOFORGE_API_KEYS` (comma-separated, from Secret Manager when deployed) are
valid: a `sk_`, `ek_` or `vc_` prefix alone is not a credential, and with the
variable empty every key is rejected. The legacy `/voice/process` check is not
behind this guard. Set `apiKey` in the Postman collection before running the
clone requests; the direct storage upload and signed download requests
deliberately send no `Authorization` header.

Browser clients use a short-lived web-session token instead of the API key
([Web sessions](#web-sessions-browser-clients)). `POST /voice/request-upload`
accepts either credential; admin, internal, metrics and `clone-with-upload`
routes keep requiring an API key and reject web tokens. The legacy
`/voice/process` check remains unauthenticated and does not accept a web token
as a credential. Existing API-key clients need no changes.

The `/voice/admin/*` routes need a `sk_` service key: only those keys carry the
`voice.monitor`, `voice.cleanup` and `voice.configure` permissions. An `ek_` or
`vc_` key gets `403`, and a missing or invalid key (or a web token) gets `401`.

## Web sessions (browser clients)

The page never receives the `sk_…` API key. A tab creates its own session,
keeps the returned token in memory, and uses it as the tab's identity; its job
list lives in `sessionStorage`.

### 1. `POST /api/web/session`

```json
{ "turnstileToken": "..." }
```

The token is verified with Cloudflare Turnstile's `siteverify` before anything
is issued; a failed check returns **403**. `TURNSTILE_SECRET_KEY` unset skips
verification and logs a startup warning. With
`WEB_SESSION_REQUIRE_TURNSTILE=true` (the Terraform default for deployed APIs),
a missing Turnstile secret makes this route return **503** instead of skipping
the check. The GCP alpha currently sets it to false and relies on the
per-IP and per-session limits alone. If
`WEB_SESSION_SIGNING_KEY` is not configured, every `/api/web/*` route returns
**503** and the other routes keep working.

Response:

```json
{
  "token": "eyJhbGciOiJIUzI1NiJ9...",
  "expiresAt": "2026-11-29T23:15:00.000Z"
}
```

`token` is an HS256 JWT containing `sid` (a random 128-bit session ID), `iat`,
`exp` and `maxExp`. It lasts `WEB_SESSION_TTL_SECONDS`, by default 43200 seconds
(12 h). `maxExp` is fixed when the session is created, at
`WEB_SESSION_MAX_AGE_SECONDS` later (default 604800 seconds, 7 days).

Per-IP limits use the client address from `X-Forwarded-For`, skipping the
`TRUST_PROXY_HOPS` proxies nearest the API (default 1, for Cloud Run alone; 2
behind a Firebase Hosting rewrite).

### 2. `POST /api/web/session/refresh`

```json
{ "token": "<web token>" }
```

Returns a new `{ "token", "expiresAt" }` with the **same `sid`**, so the tab
keeps access to its own jobs. A token that expired less than
`WEB_SESSION_REFRESH_GRACE_SECONDS` ago (default 3600 seconds, 1 h) can still
be refreshed; after that, create a new session. A refreshed token never
outlives the session's `maxExp`, and refresh returns **401** once the session
reaches it or its server-side record is gone; the tab then starts a new
session. The token is sent in the body of this one route, not as an
`Authorization` header.

### 3. Use the token on the four voice routes

Send the web token on exactly these routes:

- `POST /voice/request-upload`
- `POST /voice/clone`
- `GET /voice/jobs/{jobId}`
- `GET /voice/results/{jobId}`

```http
Authorization: Bearer <web token>
```

Ownership is enforced by `sid`:

- `request-upload` stores uploads under `uploads/<sid>/...`, e.g.
  `uploads/8f3d1c2b4e5a6f708192a3b4c5d6e7f8/1730000000000-audio.wav`, and
  records the `sid` with the upload.
- `clone` accepts only a `voiceSampleFile` uploaded by the same `sid`; another
  session's object returns **404**. The job document gets `webSessionId`.
- `jobs/{jobId}` and `results/{jobId}` with a web token return **404** (not
  403) when the job's `webSessionId` does not match, so a tab cannot discover
  another tab's jobs. Use the `fileName` returned by `request-upload` in
  `clone`, and use the `jobId` returned by `clone` for both read routes.

All other authenticated routes (admin, internal, metrics, `clone-with-upload`)
reject web tokens; use an API key there. The legacy `/voice/process` check is
unauthenticated and ignores credentials. The rest of this document's presigned
flow, polling and download steps work unchanged with a web token.

### 4. Limits

Requests that exceed a limit return **429** with a `Retry-After` header:

| Limit | Default | Applies to |
|---|---:|---|
| `WEB_SESSION_MAX_ACTIVE_JOBS` | 2 | Queued or running jobs per session |
| `WEB_SESSION_MAX_CLONES_PER_HOUR` | 10 | Clone requests per session in one hour |
| `WEB_SESSION_MAX_CREATES_PER_IP_PER_HOUR` | 20 | Session creations per client IP in one hour |

The two per-session clone limits are checked in the same store transaction that
creates the job, so parallel requests from one tab cannot get past them.
`VOICE_JOB_MAX_CONCURRENT` still caps the total number of clone tasks across
all sessions; the per-session limits are additional.

## Primary presigned flow

### 1. `POST /voice/request-upload`

Request a bounded, short-lived upload URL.

```json
{
  "fileName": "audio.wav",
  "contentType": "audio/wav"
}
```

`contentType` must be exactly one of:

- `audio/wav`
- `audio/x-wav`
- `audio/flac`
- `audio/x-flac`
- `audio/mpeg`
- `audio/ogg`

Anything else is rejected with **400 Bad Request**.

Response (201 Created):

```json
{
  "uploadUrl": "https://...",
  "fileName": "uploads/1730000000000-audio.wav",
  "uploadHeaders": {
    "Content-Type": "audio/wav",
    "x-goog-content-length-range": "1,52428800"
  },
  "method": "PUT",
  "expiresAt": "2026-11-29T12:05:00.000Z"
}
```

- `expiresAt` is five minutes after the request.
- With a web token, `fileName` is namespaced as
  `uploads/<sid>/<timestamp>-<fileName>`; with an API key it stays
  `uploads/<timestamp>-<fileName>`. Send the returned `fileName` unchanged in
  the next step.
- `uploadHeaders` are the **exact** headers the client must send. Do not add,
  remove, or change them before the upload.
- On GCS the upload is a `PUT` with the signed `x-goog-content-length-range`
  header; storage rejects an empty body or a body outside
  `1,VOICE_SAMPLE_MAX_BYTES`.
- On AWS S3 a presigned PUT cannot enforce a size range, so the response uses
  `method: "POST"`, `uploadUrl`, and `uploadFields` for a multipart form POST
  with a `content-length-range` policy condition. Send every returned field
  plus the file part named `file`.

### 2. Upload the sample directly to storage

GCP:

```javascript
const upload = await fetch(uploadUrl, {
  method: 'PUT',
  headers: uploadHeaders,
  body: audioFile,
});
if (!upload.ok) throw new Error(`Upload failed: ${upload.status}`);
```

AWS:

```javascript
const form = new FormData();
for (const [key, value] of Object.entries(uploadFields)) form.append(key, value);
form.append('file', audioFile);
const upload = await fetch(uploadUrl, { method: 'POST', body: form });
if (!upload.ok) throw new Error(`Upload failed: ${upload.status}`);
```

Do not call `/voice/clone` unless the upload succeeded.

### 3. `POST /voice/clone`

Queue the clone job using the `fileName` returned in step 1. With a web token,
the object must belong to the same session; another session's sample is
reported as **404**.

```json
{
  "voiceSampleFile": "uploads/1730000000000-audio.wav",
  "transcription": "Hello, this is a test message.",
  "language": "en",
  "speed": 1.0
}
```

Before queuing, the API checks the text length and the stored object:

- `transcription` longer than the deployment can clone before the job's time
  limit → **400 Bad Request**, with the character limit in the message. On GCP
  the limit comes from the measured generation rate and
  `VOICE_JOB_DEADLINE_SECONDS`; it is lower without a `sampleTranscript`,
  because Whisper then transcribes the sample first. Local runs have no
  deadline and only the 5000-character schema limit applies.

- missing object → **422 Unprocessable Entity**
- empty object → **422 Unprocessable Entity**
- object larger than `VOICE_SAMPLE_MAX_BYTES` → **413 Payload Too Large**
- content type not in the allowed list → **422 Unprocessable Entity**

Response (202 Accepted):

```json
{
  "jobId": "414620dcabed6c687c360e54940dd1f4",
  "status": "queued",
  "estimatedTime": 312
}
```

`estimatedTime` is the expected seconds from the start of the job execution to
the result, based on the text length: a fixed start-up cost plus the measured
F5-TTS rate per character (`VOICE_CLONE_STARTUP_SECONDS`,
`VOICE_CLONE_SECONDS_PER_CHAR`, and `VOICE_CLONE_TRANSCRIBE_SECONDS` without a
`sampleTranscript`). It does not include time spent queued behind other clones.

`sampleTranscript` is optional. F5-TTS uses only about the first 12 seconds of
the reference audio. If a sample longer than 12 seconds includes a
`sampleTranscript`, the inference worker **drops that transcript with a warning**
and transcribes the clipped audio instead. This drop is only recorded in the
worker log; the API response does not flag that the supplied transcript was
ignored. Supplying a transcript is only appropriate for samples of roughly 12
seconds or less; long samples without a transcript work normally.

### 4. `GET /voice/jobs/{jobId}`

Poll job status. A completed job returns a presigned download instead of an
internal `outputFile`:

```json
{
  "jobId": "414620dcabed6c687c360e54940dd1f4",
  "status": "completed",
  "progress": { "stage": "completed" },
  "downloadUrl": "https://...",
  "expiresAt": "2026-11-29T12:20:00.000Z",
  "createdAt": "2026-11-29T12:15:00.000Z",
  "completedAt": "2026-11-29T12:15:32.000Z"
}
```

`downloadUrl` expires 15 minutes after it is generated. It is signed with
`response-content-disposition: attachment; filename="<jobId>.wav"`. If signing
is temporarily unavailable, the status response omits `downloadUrl` and
`expiresAt`; retry the status read or call `/voice/results/{jobId}`.

With a web token, a job whose `webSessionId` does not match the token's `sid`
returns **404**, as does a missing job; API-key callers keep the existing
behaviour.

Status values: `queued`, `dispatched`, `running`, `transcribing`, `generating`,
`uploading`, `completed`, `failed`.

A job that runs out of time ends `failed` with an `error` starting
`TimeoutError:`. The worker stops itself at `VOICE_JOB_DEADLINE_SECONDS`, a few
minutes before the Cloud Run task timeout, instead of being killed.

### 5. Download the result

Either open `downloadUrl` from the status response, or call
`GET /voice/results/{jobId}`:

```json
{
  "downloadUrl": "https://...",
  "expiresAt": "2026-11-29T12:20:00.000Z"
}
```

The results endpoint no longer streams the WAV through the API; follow the
signed URL directly. A missing job returns **404**, an unfinished job returns
**400**, and a temporary signing failure returns **503**.

## Convenience path: `POST /voice/clone-with-upload`

`multipart/form-data` upload in one request, intended for small samples:

- `voiceSample` (required): audio file, **10 MB maximum**
- `transcription` (required): text to synthesize (max 5000 characters)
- `language` (optional): default `en`
- `speed` (optional): `0.5`–`2.0`, default `1.0`
- `sampleTranscript` (optional): same 12-second rule applies

It uses the same MIME allowlist as `/voice/request-upload`, but the API buffers
the file and is limited to 10 MB. Use the presigned flow above for larger
samples. Returns the same 202 response as `/voice/clone`.

## Legacy check: `POST /voice/process`

`{"transcript": "...", "fileName": "uploads/..."}` verifies that an object
exists and returns `{"status": "ok"}`. It does not queue a job. It is retained
for older clients; new clients should call `/voice/clone`.

## Errors

| Status | Meaning |
|---|---|
| 400 | Invalid request body, MIME type, or job not completed |
| 401 | Missing, invalid, or expired web token (outside the refresh grace period), or a web token used on an API-key-only route |
| 403 | Turnstile verification failed |
| 404 | Job not found, or a web session accessing another session's sample/job |
| 413 | Sample exceeds the configured size limit |
| 422 | Sample object missing or has an unsupported stored content type |
| 429 | Rate limit exceeded (10 requests/minute/IP, or a web-session limit; includes `Retry-After`) |
| 500 | Server or inference failure |
| 503 | `/api/web/*` unavailable because no web-session signing key is configured |

## Configuration

```bash
CLOUD_PROVIDER=aws            # or gcp
ECHOFORGE_SAMPLES_BUCKET=echoforge-samples
AWS_REGION=us-east-1          # AWS only
VOICE_SAMPLE_MAX_BYTES=52428800  # default: 50 MiB

# API keys (required: with none listed, every API key is rejected)
ECHOFORGE_API_KEYS=sk_one,ek_two  # comma-separated accepted keys

# Client IP for per-IP limits
TRUST_PROXY_HOPS=1                # default: 1 (Cloud Run); 2 behind Firebase Hosting

# Web sessions (plain env vars; no cloud-specific SDK in the API)
WEB_SESSION_SIGNING_KEY=<secret>  # required for /api/web/* (at least 32 random bytes)
TURNSTILE_SECRET_KEY=<secret>     # unset skips Turnstile (local dev only)
WEB_SESSION_REQUIRE_TURNSTILE=true         # no Turnstile secret means 503, never a skipped check (Terraform default)
WEB_SESSION_TTL_SECONDS=43200              # default: 12 h
WEB_SESSION_MAX_AGE_SECONDS=604800         # default: 7 days; refresh cannot extend past this
WEB_SESSION_REFRESH_GRACE_SECONDS=3600     # default: 1 h
WEB_SESSION_MAX_ACTIVE_JOBS=2              # default: 2 queued/running jobs per session
WEB_SESSION_MAX_CLONES_PER_HOUR=10         # default: 10 clones/session/hour
WEB_SESSION_MAX_CREATES_PER_IP_PER_HOUR=20 # default: 20 sessions/IP/hour
```

`VOICE_SAMPLE_MAX_BYTES` is the single limit used for the signed upload range,
the `/voice/clone` object check, and the Cloud Run worker. Terraform exposes it
as `voice_sample_max_bytes`.

The API-key list and both web-session secrets are read as ordinary environment
variables. On GCP, Cloud Run injects them from Secret Manager (Terraform
generates the signing key and the first service API key; the Turnstile value is
added to its secret by hand), and ECS/Lambda can inject them from Secrets
Manager. See
[`infrastructure/gcp/README.md`](../../infrastructure/gcp/README.md) for the
Terraform variables and defaults.

## Postman

Import
[`postman/EchoForge.postman_collection.json`](./postman/EchoForge.postman_collection.json)
for the primary flow, the convenience path, and the negative cases.
