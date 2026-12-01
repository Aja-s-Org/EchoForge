# Quick start

## Prerequisites

- Node.js and npm.
- Python 3 with `venv`, for the inference service and its tests.
- Docker, to build images.

```bash
git clone https://github.com/Aja-s-Org/EchoForge.git
cd EchoForge
npm ci
```

## Run the tests

```bash
npx nx run-many -t lint test        # every TypeScript project
npx nx run voice-inference:test-python
```

Coverage reports are written under `coverage/`.

## Run the API and the web app

```bash
npx nx serve backend-api    # http://localhost:3000/api
npx nx serve web            # http://localhost:4200, proxies /api to the API
```

Run locally like this, the API keeps jobs in memory. To accept API-key requests, set `ECHOFORGE_API_KEYS`; to issue browser sessions, set `WEB_SESSION_SIGNING_KEY` to at least 32 random bytes. Everything else has a default; see [Configuration](/api/configuration).

Samples are uploaded straight to a cloud bucket, so a local run still needs one: set `CLOUD_PROVIDER`, `ECHOFORGE_SAMPLES_BUCKET` and credentials for it.

To point the web app at a deployed API instead:

```bash
ECHOFORGE_API_ORIGIN=https://<api-host> npx nx serve web
```

## Generate speech locally

The API's local launcher sends each clone to the inference service at `VOICE_INFERENCE_URL`. Running that service needs the model weights (about 3 GB); see [Voice inference › Development](/components/voice-inference#development).

## Preview these docs

```bash
npx nx run docs:dev      # http://localhost:5173/EchoForge/
npx nx run docs:build    # fails on dead links
```
