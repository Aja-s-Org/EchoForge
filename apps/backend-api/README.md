# Backend API

NestJS API for EchoForge voice processing. See
[`VOICE_CLONING_API.md`](./VOICE_CLONING_API.md) for the full contract and
[`postman/EchoForge.postman_collection.json`](./postman/EchoForge.postman_collection.json)
for a runnable collection.

## Primary flow: presigned upload and download

1. `POST /api/voice/request-upload` with `fileName` and one of the supported
   content types (`audio/wav`, `audio/x-wav`, `audio/flac`, `audio/x-flac`,
   `audio/mpeg`, `audio/ogg`). Other types return 400.
2. The response contains `uploadUrl`, `fileName`, `uploadHeaders`, and
   `expiresAt` (five minutes). Send the file directly to storage using exactly
   those headers. GCS uses `PUT` with a signed `x-goog-content-length-range`;
   S3 uses a multipart `POST` with `uploadFields` and a `content-length-range`
   policy. Storage rejects over-limit uploads.
3. `POST /api/voice/clone` with `voiceSampleFile` set to the returned
   `fileName`. The API checks the object before queuing: missing → 422, too
   large → 413, wrong stored content type → 422.
4. Poll `GET /api/voice/jobs/:jobId`. A completed job contains `downloadUrl` and
   `expiresAt` instead of `outputFile`.
5. Follow `downloadUrl`, or call `GET /api/voice/results/:jobId` to receive the
   same signed URL (15 minutes, fixed `attachment; filename="<jobId>.wav"`).
   The API no longer streams WAV bytes.

### Example

```javascript
const { uploadUrl, fileName, uploadHeaders, method, uploadFields } = await (
  await fetch('/api/voice/request-upload', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileName: 'audio.wav', contentType: 'audio/wav' }),
  })
).json();

if (method === 'PUT') {
  await fetch(uploadUrl, { method: 'PUT', headers: uploadHeaders, body: audioFile });
} else {
  const form = new FormData();
  Object.entries(uploadFields).forEach(([key, value]) => form.append(key, value));
  form.append('file', audioFile);
  await fetch(uploadUrl, { method: 'POST', body: form });
}

const { jobId } = await (
  await fetch('/api/voice/clone', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ voiceSampleFile: fileName, transcription: 'Hello' }),
  })
).json();
```

## Convenience path

`POST /api/voice/clone-with-upload` accepts a multipart `voiceSample` in one
request. It uses the same MIME allowlist but is intentionally limited to **10
MB** because the API buffers the file. Use presigned upload for larger samples.

`sampleTranscript` (on either path) is ignored for samples longer than about 12
seconds: the worker drops it with a warning and transcribes the clipped audio,
because F5-TTS only uses ~12 seconds of the reference.

`POST /api/voice/process` remains as a legacy file-existence check only; it does
not queue a job.

## Validation and security

- Path traversal (`..`) and null bytes in `fileName` are rejected.
- Object keys are constrained to `uploads/{timestamp}-{name}`.
- Content type is validated for both presigned and multipart uploads and again
  against stored object metadata before `/voice/clone` queues a job.
- A single `VOICE_SAMPLE_MAX_BYTES` (default `52428800`) controls the signed
  range, the API check, and the Cloud Run worker.

## Development

Run tests:

```bash
npm test
```

Run with coverage:

```bash
npm run test:coverage
```

### Environment variables

- `CLOUD_PROVIDER`: `aws` (default) or `gcp`
- `ECHOFORGE_SAMPLES_BUCKET`: bucket name (default `echoforge-samples`)
- `AWS_REGION`: AWS region (default `us-east-1`)
- `VOICE_SAMPLE_MAX_BYTES`: shared sample limit (default `52428800`)
- `PORT`: server port (default `3000`)

### Running the server

```bash
npx nx serve backend-api
npx nx build backend-api
node dist/apps/backend-api/main.js
```

## Architecture

```
src/
├── app/
│   ├── dto/                  # Zod validation schemas
│   ├── app.controller.ts     # presigned upload / legacy process endpoints
│   ├── voice.controller.ts   # clone, status, results, multipart clone
│   └── app.module.ts         # NestJS module config
├── config/voice-constants.ts # shared MIME list, size limits, TTLs
├── pipes/                    # Zod validation pipe
├── services/                 # storage, voice jobs, error handling
└── main.ts                   # application entry point
```

Coverage reports are written to `coverage/apps/backend-api/`.
