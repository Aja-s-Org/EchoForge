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

`ApiKey <api-key>` is also accepted. `POST /voice/request-upload` and the legacy
`/voice/process` check are not currently behind this middleware. Set `apiKey`
in the Postman collection before running the clone requests; the direct storage
upload and signed download requests deliberately send no `Authorization` header.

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

Queue the clone job using the `fileName` returned in step 1.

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
| 404 | Job not found |
| 413 | Sample exceeds the configured size limit |
| 422 | Sample object missing or has an unsupported stored content type |
| 429 | Rate limit exceeded (10 requests/minute/IP) |
| 500 | Server or inference failure |

## Configuration

```bash
CLOUD_PROVIDER=aws            # or gcp
ECHOFORGE_SAMPLES_BUCKET=echoforge-samples
AWS_REGION=us-east-1          # AWS only
VOICE_SAMPLE_MAX_BYTES=52428800  # default: 50 MiB
```

`VOICE_SAMPLE_MAX_BYTES` is the single limit used for the signed upload range,
the `/voice/clone` object check, and the Cloud Run worker. Terraform exposes it
as `voice_sample_max_bytes`.

## Postman

Import
[`postman/EchoForge.postman_collection.json`](./postman/EchoForge.postman_collection.json)
for the primary flow, the convenience path, and the negative cases.
