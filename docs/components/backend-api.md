# Backend API

`apps/backend-api` is the NestJS service behind `/api`. It signs uploads and downloads, checks samples, queues clone jobs and reports their progress. It never runs the model itself: on AWS each clone is an [ECS worker task](./voice-inference#worker), started from an SQS message (on the shelved Google Cloud deployment, a Cloud Run job execution started through Pub/Sub). The routes are documented in the [API reference](/api/reference).

## Run it

```bash
npx nx serve backend-api        # http://localhost:3000/api
npx nx test backend-api
npx nx build backend-api
node dist/apps/backend-api/main.js
```

Locally, with no environment set, jobs are kept in memory (`JOB_STORE=memory`) and run in-process against `VOICE_INFERENCE_URL` (`VOICE_JOB_LAUNCHER=local`). Every variable is listed on [Configuration](/api/configuration).

Coverage reports are written to `coverage/apps/backend-api/`.

## Validation and security

- Request bodies are checked with Zod schemas.
- `fileName` values with `..` or null bytes are rejected, and object keys are always `uploads/{timestamp}-{name}` (or `uploads/{sid}/...` for a web session).
- The content type is checked when the upload is signed, again by storage, and once more against the stored object before `/voice/clone` queues a job.
- One `VOICE_SAMPLE_MAX_BYTES` controls the signed range, the API check and the worker.
- Request text (`transcription`) is stored in the job but never logged or returned in a status response. `sampleTranscript` is accepted but no longer stored (#121).

## Source layout

```text
src/
├── app/
│   ├── dto/                      # Zod validation schemas
│   ├── app.controller.ts         # request-upload, legacy process
│   ├── voice.controller.ts       # clone, jobs, results, clone-with-upload
│   ├── web-session.controller.ts # /web/session, /web/session/refresh
│   ├── voice-admin.controller.ts # /voice/admin/*
│   ├── internal.controller.ts    # /internal/* (Pub/Sub and Scheduler)
│   └── app.module.ts
├── auth/                         # API keys, web sessions, internal OIDC
├── config/                       # limits, TTLs, time estimates
├── jobs/                         # job store, dispatcher, events, sweep
├── pipes/                        # Zod validation pipe
├── services/                     # storage, inference client, errors
└── main.ts
```

## Related

- [Job store](./job-store): how jobs are persisted.
- [Storage utils](./storage-utils): the signing helpers.
- [Architecture](/guide/architecture): how the API, Pub/Sub and the worker fit together.
