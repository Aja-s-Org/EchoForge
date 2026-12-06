# Clone a voice

Samples go straight to cloud storage through a presigned URL, so files up to 50 MB never pass through the API. Storage itself rejects an upload that is too big or the wrong type, before any job is queued.

```text
request-upload → PUT to storage → clone → poll jobs/:id → download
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
  "uploadHeaders": {
    "Content-Type": "audio/wav",
    "x-goog-content-length-range": "1,52428800"
  },
  "method": "PUT",
  "expiresAt": "2026-11-29T12:05:00.000Z"
}
```

- The URL expires five minutes after the request.
- `fileName` is the object key to pass to the next step unchanged. With a web token it is `uploads/<sid>/<timestamp>-<name>`; with an API key, `uploads/<timestamp>-<name>`.
- `uploadHeaders` are the **exact** headers to send. Don't add, remove or change any of them.
- On AWS S3 a presigned `PUT` can't enforce a size range, so the response has `method: "POST"` and `uploadFields` for a multipart form with a `content-length-range` policy.
- On Google Cloud Storage (the shelved Google Cloud deployment) the upload is a `PUT` with a signed `x-goog-content-length-range`, so an empty body or one over `VOICE_SAMPLE_MAX_BYTES` is refused.
- `fileName` values with `..` or null bytes are rejected.

## 2. Upload the sample

::: code-group

```js [AWS (POST form)]
const form = new FormData();
for (const [key, value] of Object.entries(uploadFields))
  form.append(key, value);
form.append('file', audioFile);
const upload = await fetch(uploadUrl, { method: 'POST', body: form });
if (!upload.ok) throw new Error(`Upload failed: ${upload.status}`);
```

```js [Google Cloud, shelved (PUT)]
const upload = await fetch(uploadUrl, {
  method: 'PUT',
  headers: uploadHeaders,
  body: audioFile,
});
if (!upload.ok) throw new Error(`Upload failed: ${upload.status}`);
```

:::

Only go on to step 3 if the upload succeeded.

## 3. Queue the clone

<span class="method post">POST</span> `/voice/clone`

```json
{
  "voiceSampleFile": "uploads/1730000000000-audio.wav",
  "transcription": "Hello, this is a test message.",
  "language": "en",
  "speed": 1.0
}
```

| Field              | Required | Notes                                                                                          |
| ------------------ | -------- | ---------------------------------------------------------------------------------------------- |
| `voiceSampleFile`  | yes      | The `fileName` from step 1                                                                     |
| `transcription`    | yes      | The text to say. Up to 5000 characters, and less on a deployment with a time limit (see below) |
| `language`         | no       | `en` (default) or `zh`                                                                         |
| `speed`            | no       | `0.5` to `2.0`, default `1.0`                                                                  |
| `sampleTranscript` | no       | What the sample says. Only useful for samples of about 12 seconds or less                      |

Before queuing, the API checks the text and the stored object:

| Problem                                                                                            | Status |
| -------------------------------------------------------------------------------------------------- | ------ |
| Text longer than the deployment can clone before the job's time limit. The message gives the limit | `400`  |
| Object missing or empty                                                                            | `422`  |
| Object larger than `VOICE_SAMPLE_MAX_BYTES`                                                        | `413`  |
| Stored content type not allowed                                                                    | `422`  |
| With a web token, a sample uploaded by another session                                             | `404`  |

When `VOICE_JOB_DEADLINE_SECONDS` is set, as on the shelved Google Cloud deployment, the text limit comes from the measured generation rate and that deadline. It is lower without a `sampleTranscript`, because Whisper then transcribes the sample first. Local runs have no deadline, and AWS Terraform doesn't set one, so only the 5000-character limit applies there.

Response, `202 Accepted`:

```json
{
  "jobId": "414620dcabed6c687c360e54940dd1f4",
  "status": "queued",
  "estimatedTime": 312
}
```

`estimatedTime` is the expected number of seconds from when the job starts to the result: a fixed start-up cost plus the configured rate per character. It doesn't count time spent queued behind other clones. If a GPU job falls back to CPU, the next `GET /voice/jobs/{jobId}` includes the updated, longer estimate.

::: tip The 12-second rule
F5-TTS uses only about the first 12 seconds of the reference. If a longer sample comes with a `sampleTranscript`, the worker drops the transcript with a warning in its log and transcribes the clipped audio instead. The API response doesn't say so. Long samples without a transcript work normally.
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

Status moves through `queued`, `dispatched`, `running`, `transcribing`, `generating` and `uploading`, and ends at `completed` or `failed`. `progress` goes from 0 to 100 across the whole clone, split or not; with an API key, `parts` and `progressDetail` add each part's chunk counts.

- A failed job has an `error`. One that ran out of time starts with `TimeoutError:`: the worker stops itself at `VOICE_JOB_DEADLINE_SECONDS`, a few minutes before the task timeout (Cloud Run, on the shelved Google Cloud deployment), instead of being killed. A web token gets a short friendly message instead of the worker's error.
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

if (ticket.method === 'PUT') {
  await fetch(ticket.uploadUrl, {
    method: 'PUT',
    headers: ticket.uploadHeaders,
    body: audioFile,
  });
} else {
  const form = new FormData();
  Object.entries(ticket.uploadFields).forEach(([key, value]) =>
    form.append(key, value)
  );
  form.append('file', audioFile);
  await fetch(ticket.uploadUrl, { method: 'POST', body: form });
}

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
