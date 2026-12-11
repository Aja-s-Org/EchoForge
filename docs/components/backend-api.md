# Backend API

`apps/backend-api` is the NestJS service behind `/api`. It signs uploads and downloads, checks samples, queues clone and enhancement jobs and reports their progress. It never runs a model itself: each job is an [ECS worker task](./voice-inference#worker), started from an SQS message. The routes are documented in the [API reference](/api/reference).

## Run it

```bash
npx nx serve backend-api        # http://localhost:3000/api
npx nx test backend-api
npx nx build backend-api
node dist/apps/backend-api/main.js
```

Locally, with no environment set, jobs are kept in memory (`JOB_STORE=memory`) and run in-process against `VOICE_INFERENCE_URL` (`VOICE_JOB_LAUNCHER=local`). Every variable is listed on [Configuration](/api/configuration).

The app is an ES module package (`"type": "module"`, TypeScript `module: nodenext`), as NestJS 12 requires. `tsc` compiles it file by file and Node runs the output as it is, so a relative import names the compiled file: `import { AppModule } from './app/app.module.js'`. Use `import.meta.dirname` where CommonJS had `__dirname`.

Coverage reports are written to `coverage/apps/backend-api/`.

## Enhancement

`enhance.controller.ts` has the two [enhancement](/api/enhance) routes (#162); the upload, job status, result and credit routes are the ones clones use.

- **`GET /voice/enhance/estimate`** (`?mode=&durationSeconds=`) returns `mode`, `durationSeconds`, `estimatedSeconds`, `creditSeconds`, `creditRate`, `maxDurationSeconds` and `backend` (`cpu` or `gpu`). It only does arithmetic on the configuration in `config/enhance-estimate.ts`, and reads no state.
- **`POST /voice/enhance`** takes `audioFile`, `durationSeconds` and optionally `mode` (`denoise` by default, `strong_denoise`, `remove_music` or `restore`), `sampleRate` and `outputFormat`. It checks that the upload exists and is audio, refuses a recording longer than the route's limit with `400`, reserves `creditSeconds`, writes a job with `kind: "enhance"` and an `enhancement` map, publishes it to the same queue as clones, and answers `202` with `{ jobId, status: "queued", estimatedTime, creditSeconds }`. It asks for no voice consent.
- **`GET /voice/results/:jobId/original/playback`** signs a listen-only link to the recording as uploaded, for the before/after player.

The time model is a fixed start-up plus a rate per second of recording, per mode, and the longest recording accepted is the mode's processing cap divided by its rate. Every value is a `VOICE_ENHANCE_*` variable on [Configuration](/api/configuration#voice-enhancement).

**GPU routing (#186).** `routeEnhancement` picks the backend. With `VOICE_GPU_THRESHOLD_SECONDS` set, `strong_denoise`, `remove_music` and `restore` take the GPU time model when their CPU estimate is over the threshold, or when the recording is longer than the CPU task accepts (#204), in which case the GPU's limit applies; `denoise` never does. The estimate route and `POST /voice/enhance` both call it, so they agree for a cold GPU. `POST /voice/enhance` also asks the launcher whether a warm GPU has a free slot, and if so routes a heavy mode there with no start-up time in its estimate. A GPU job is stored with `backend: "gpu"` and `metadata.gpuFallback`: the CPU estimate when the recording also fits the CPU limit, or `{ gpuOnly: true }` when it doesn't (`jobs/gpu-fallback.ts`). The dispatcher and the sweep reroute the first kind to the CPU task when the GPU slots are full or the GPU task does not claim the job within `VOICE_GPU_SCALEUP_TIMEOUT_SECONDS`, as they do for a clone. A GPU-only job waits for a slot instead, and the sweep fails it with `failQueuedJob`, which releases its credits, when the GPU cannot start its task in time. See [GPU routing](/api/enhance#gpu-routing).

## Validation and security

- Request bodies are checked with Zod schemas.
- `fileName` values with `..` or null bytes are rejected, and object keys are always `uploads/{timestamp}-{name}` (or `uploads/{sid}/...` for a web session).
- The content type is checked when the upload is signed, again by storage, and once more against the stored object before `/voice/clone` or `/voice/enhance` queues a job.
- One `VOICE_SAMPLE_MAX_BYTES` controls the signed range, the API check and the worker.
- Request text (`transcription`) is stored in the job but never logged or returned in a status response. `sampleTranscript` is accepted but no longer stored (#121).

## Source layout

```text
src/
├── app/
│   ├── dto/                      # Zod validation schemas
│   ├── app.controller.ts         # request-upload, legacy process
│   ├── voice.controller.ts       # clone, jobs, results, clone-with-upload
│   ├── enhance.controller.ts     # /voice/enhance, /voice/enhance/estimate
│   ├── web-session.controller.ts # /web/session, /web/session/refresh
│   ├── voice-admin.controller.ts # /voice/admin/*
│   └── app.module.ts
├── auth/                         # API keys and web sessions
├── config/                       # limits, TTLs, time estimates
├── jobs/                         # job store, dispatcher, events, sweep
├── pipes/                        # Zod validation pipe
├── services/                     # storage, inference client, errors
└── main.ts
```

## Related

- [Job store](./job-store): how jobs are persisted.
- [Storage utils](./storage-utils): the signing helpers.
- [Architecture](/guide/architecture): how the API, queues and the worker fit together.
