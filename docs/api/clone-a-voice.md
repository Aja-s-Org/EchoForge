# Clone a voice

Samples go straight to cloud storage through a presigned URL, so files up to 50 MB never pass through the API. Storage itself rejects an upload that is too big or the wrong type, before any job is queued.

```text
request-upload → S3 POST → clone → poll jobs/:id → download
```

Each step works the same with an [API key](./#authentication) or a [web token](./web-sessions).

## 1. Ask for an upload URL

<span class="method post">POST</span> `/voice/request-upload`

```json
{
  "fileName": "audio.wav",
  "contentType": "audio/wav"
}
```

`contentType` must be one of `audio/wav`, `audio/x-wav`, `audio/flac`, `audio/x-flac`, `audio/mpeg` or `audio/ogg`. Anything else returns `400`.

Response, `201 Created`:

```json
{
  "uploadUrl": "https://...",
  "fileName": "uploads/1730000000000-audio.wav",
  "method": "POST",
  "uploadFields": {
    "Content-Type": "audio/wav",
    "key": "uploads/1730000000000-audio.wav",
    "policy": "...",
    "x-amz-algorithm": "AWS4-HMAC-SHA256",
    "x-amz-credential": "...",
    "x-amz-date": "...",
    "x-amz-signature": "..."
  },
  "expiresAt": "2026-11-29T12:05:00.000Z"
}
```

- The URL expires five minutes after the request.
- `fileName` is the object key to pass to the next step unchanged. With a web token it is `uploads/<sid>/<timestamp>-<name>`; with an API key, `uploads/<timestamp>-<name>`.
- `uploadFields` are the **exact** form fields to send. Don't add, remove or change any of them.
- The upload uses an S3 presigned `POST` with an `uploadFields` policy that enforces the content-length range.
- `fileName` values with `..` or null bytes are rejected.

## 2. Upload the sample

```js
const form = new FormData();
for (const [key, value] of Object.entries(uploadFields))
  form.append(key, value);
form.append('file', audioFile);
const upload = await fetch(uploadUrl, { method: 'POST', body: form });
if (!upload.ok) throw new Error(`Upload failed: ${upload.status}`);
```

Only go on to step 3 if the upload succeeded.

## 3. Queue the clone

<span class="method post">POST</span> `/voice/clone`

```json
{
  "voiceSampleFile": "uploads/1730000000000-audio.wav",
  "transcription": "Hello, this is a test message.",
  "language": "en",
  "expressiveness": 0.5,
  "pacing": 0.5,
  "sampleCleanup": "denoise",
  "sampleDurationSeconds": 8.5,
  "voiceConsent": { "accepted": true, "version": "consent-v1" }
}
```

| Field              | Required         | Notes                                                                                            |
| ------------------ | ---------------- | ------------------------------------------------------------------------------------------------ |
| `voiceSampleFile`  | yes              | The `fileName` from step 1                                                                       |
| `transcription`    | yes              | The text to say. Up to 5000 characters, and less on a deployment with a time limit (see below)   |
| `language`         | no               | `ar`, `da`, `de`, `el`, `en` (default), `es`, `fi`, `fr`, `he`, `hi`, `it`, `ko`, `ms`, `nl`, `no`, `pl`, `pt`, `ru`, `sv`, `sw`, `tr` or `zh`. Japanese is not offered. Hebrew and Russian are read without added diacritics or stress marks |
| `expressiveness`   | no               | `0.25` to `2.0`, default `0.5`. Higher is more emotional and dramatic (Chatterbox `exaggeration`) |
| `pacing`           | no               | `0` to `1.0`, default `0.5`. Lower is slower and more deliberate, and `0` carries the least accent over from the sample (Chatterbox `cfg_weight`) |
| `speed`            | no               | `0.5` to `2.0`. Accepted and ignored since #121: Chatterbox has no speed setting, so use `pacing` |
| `sampleTranscript` | no               | Up to 1000 characters. Accepted and ignored since #121: Chatterbox needs no transcript of the sample |
| `sampleCleanup` | no | `off` (default) or `denoise`; DeepFilterNet3 denoises, trims and normalises the first ten seconds before cloning |
| `sampleDurationSeconds` | when cleanup is `denoise` | Client-measured duration used for the credit quote; the worker independently cleans up to ten seconds from the actual file |
| `voiceConsent`     | with a web token | The [voice-consent attestation](#voice-consent): `{ "accepted": true, "version": "consent-v1" }` |

Cleanup adds `ceil(min(sampleDurationSeconds, 10) × 0.25)` credit seconds (at least one when enabled) to the clone reservation. The original upload is kept unchanged. The additional denoise time is included in the clone's estimate, and cleanup clones run on CPU.

### Voice consent

Cloning someone's voice without their permission is the main way this product can be misused, so every clone from the web app needs the user to confirm they have the right to use the voice (#119). The web form shows a required checkbox, unticked by default, with this exact wording:

> I am the person in this recording, or I have their permission to clone their voice.

The wording and its version, `consent-v1`, live in one constant: `apps/backend-api/src/config/voice-consent.ts`, with a copy in the web app that a test keeps in sync. Changing the wording means bumping the version; from then on the API refuses clones that send the old version, so a page still showing the old text must reload and the user must tick the new one. A bump has a short window during a deploy, between the Terraform apply (new API) and the web upload plus CloudFront invalidation, when a reload still serves the old wording.

| Caller                                     | `voiceConsent`                   |
| ------------------------------------------ | -------------------------------- |
| Anonymous web session                      | Required                         |
| Signed-in user (web token + account token) | Required                         |
| Admin (signed in, in the `admin` group)    | Not needed; ignored in any shape |
| API key (`sk_`, `ek_`, `vc_`)              | Not needed; ignored in any shape |

::: warning API-key clients are responsible for consent
Service API-key clients are exempt from the attestation. Whoever holds the key is responsible for having the speaker's permission before cloning their voice, and nothing about consent is recorded on their jobs.
:::

Refusals, before any job is created:

| `code`                 | Status | When                                                            |
| ---------------------- | ------ | --------------------------------------------------------------- |
| `VoiceConsentRequired` | `400`  | `voiceConsent` is missing or not an object, or `accepted` isn't the boolean `true` (`"true"` doesn't count) |
| `VoiceConsentOutdated` | `400`  | `version` is missing, not a string, or not the current one. Reload to show the new wording |

A malformed `voiceConsent` gets one of these codes too, never a generic validation error. Both bodies carry `currentVersion`, for example `{ "statusCode": 400, "code": "VoiceConsentOutdated", "message": "…", "currentVersion": "consent-v1" }`.

Each accepted web clone stores the record on its job as `voiceConsent`:

| Field          | Notes                                                                                                          |
| -------------- | -------------------------------------------------------------------------------------------------------------- |
| `version`      | The version the user ticked                                                                                    |
| `acceptedAt`   | ISO time the API accepted it                                                                                   |
| `ownerSub`     | The signed-in user's Cognito `sub`; absent for anonymous sessions                                              |
| `webSessionId` | The browser tab's web session                                                                                  |
| `ipHash`       | Hex HMAC-SHA256 of the client IP under a server-side salt (see [Configuration](./configuration)). Never the IP |

The client IP is the one the web-session limits use: the address left of the trusted proxy hops in `X-Forwarded-For` (`TRUST_PROXY_HOPS`). The record appears in the user's [history](./history) (version and time) and in the [admin clone detail](./admin) (all of it).

An admin or API-key clone stores no record but `voiceConsentExempt: "admin"` or `"api-key"` instead, so a clone made before consent was required (neither field) can be told apart from an exempt one.

Before queuing, the API checks the text and the stored object:

| Problem                                                                                            | Status |
| -------------------------------------------------------------------------------------------------- | ------ |
| Text longer than the deployment can clone before the job's time limit. The message gives the limit | `400`  |
| Object missing or empty                                                                            | `422`  |
| Object larger than `VOICE_SAMPLE_MAX_BYTES`                                                        | `413`  |
| Stored content type not allowed                                                                    | `422`  |
| With a web token, a sample uploaded by another session                                             | `404`  |

When `VOICE_JOB_DEADLINE_SECONDS` is set, the text limit comes from the measured generation rate and that deadline. Whether a `sampleTranscript` is sent makes no difference since #121. Local runs have no deadline, and AWS Terraform doesn't set one, so only the 5000-character limit applies there.

Response, `202 Accepted`:

```json
{
  "jobId": "414620dcabed6c687c360e54940dd1f4",
  "status": "queued",
  "estimatedTime": 312
}
```

`estimatedTime` is the expected number of seconds from when the job starts to the result: a fixed start-up cost plus the configured rate per character. It doesn't count time spent queued behind other clones. If a GPU job falls back to CPU, the next `GET /voice/jobs/{jobId}` includes the updated, longer estimate.

::: tip The 10-second rule
Chatterbox uses only about the first 10 seconds of the reference, so a clean 5 to 10 seconds of one speaker is all it needs. Longer samples work, but the rest is ignored.
:::

Long scripts are split into parts and generated side by side; see [Performance › Long clones are split](/performance/#long-clones-are-split).

## 4. Poll the job

<span class="method get">GET</span> `/voice/jobs/{jobId}`

Poll every few seconds. A finished job carries a signed download link:

```json
{
  "jobId": "414620dcabed6c687c360e54940dd1f4",
  "status": "completed",
  "estimatedTime": 312,
  "progress": 100,
  "downloadUrl": "https://...",
  "expiresAt": "2026-11-29T12:20:00.000Z",
  "createdAt": "2026-11-29T12:15:00.000Z",
  "completedAt": "2026-11-29T12:15:32.000Z"
}
```

Current Chatterbox jobs move through `queued`, `dispatched`, `running`, `generating` and `uploading`, then end at `completed` or `failed`; there is no transcription step. `transcribing` remains a valid legacy status for older jobs. `progress` goes from 0 to 100 across the whole clone, split or not; with an API key, `parts` and `progressDetail` add each part's chunk counts.

- A failed job has an `error`. One that ran out of time starts with `TimeoutError:`: the worker stops itself at `VOICE_JOB_DEADLINE_SECONDS`, a few minutes before the task timeout, instead of being killed. A web token gets a short friendly message instead of the worker's error.
- A clone fails as soon as any part fails, a part stops heartbeating or never starts, or it runs well past its estimate; its other tasks are stopped, its files deleted and its credits refunded. See [When a part fails](/performance/#when-a-part-fails).
- If signing is briefly unavailable, the response leaves out `downloadUrl` and `expiresAt`. Poll again or call the results route.
- With a web token, another session's job returns `404`, the same as a missing one.

The stored job document is described by [`docs/job-schema.json`](https://github.com/Aja-s-Org/EchoForge/blob/main/docs/job-schema.json).

## 5. Download the result

Follow `downloadUrl`, or fetch a fresh one:

<span class="method get">GET</span> `/voice/results/{jobId}`

```json
{
  "downloadUrl": "https://...",
  "expiresAt": "2026-11-29T12:20:00.000Z"
}
```

The link lasts 15 minutes and downloads as `attachment; filename="<jobId>.wav"`. The API never streams the WAV itself. A missing job returns `404`, an unfinished one `400`, and a temporary signing failure `503`.

## Full example

```js
const auth = { Authorization: `Bearer ${token}` };

const ticket = await (
  await fetch('/api/voice/request-upload', {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileName: 'audio.wav', contentType: 'audio/wav' }),
  })
).json();

const form = new FormData();
Object.entries(ticket.uploadFields).forEach(([key, value]) =>
  form.append(key, value)
);
form.append('file', audioFile);
await fetch(ticket.uploadUrl, { method: 'POST', body: form });

const { jobId } = await (
  await fetch('/api/voice/clone', {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      voiceSampleFile: ticket.fileName,
      transcription: 'Hello',
    }),
  })
).json();

let job;
do {
  await new Promise((resolve) => setTimeout(resolve, 3000));
  job = await (
    await fetch(`/api/voice/jobs/${jobId}`, { headers: auth })
  ).json();
} while (job.status !== 'completed' && job.status !== 'failed');
```

## Small samples in one request

If a sample is under 10 MB, [`POST /voice/clone-with-upload`](./reference#post-voice-clone-with-upload) takes the file and the text as one multipart request. The API buffers the file, so use the presigned flow for anything larger.
