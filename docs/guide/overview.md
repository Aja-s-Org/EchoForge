# Overview

EchoForge clones a voice. Give it a short recording of someone speaking and a script, and it returns a WAV of that voice reading the script. It uses [Chatterbox](https://github.com/resemble-ai/chatterbox) Multilingual V3 for speech in 22 languages (Japanese isn't offered). Chatterbox needs no transcript of the recording; the web app has expressiveness and pacing sliders.

## What's in the repository

It's an Nx monorepo.

| Project                                               | What it is                                                    |
| ----------------------------------------------------- | ------------------------------------------------------------- |
| [`apps/backend-api`](/components/backend-api)         | NestJS API: signs uploads, queues clones, reports progress    |
| [`apps/voice-inference`](/components/voice-inference) | Python Chatterbox service and the worker that runs each clone |
| [`apps/web`](/components/web-app)                     | React browser app                                             |
| [`packages/storage-utils`](/components/storage-utils) | S3 signing helpers                                            |
| `infrastructure/aws`                                  | Terraform for the [AWS deployment](/deploy/aws/)              |
| `docs`                                                | This site                                                     |

## Key ideas

- **Files never pass through the API.** Samples go straight to cloud storage on a signed URL, and results come back the same way. Storage itself rejects an upload that's too big or the wrong type.
- **Clones are background jobs.** The API queues a job and returns at once. Each clone runs as its own ECS task, so nothing runs, or costs money, between clones.
- **Long scripts are split.** A script that would take more than about 30 minutes is cut at sentence ends into up to four parts that run side by side.
- **Browsers don't hold keys.** Each tab gets its own short-lived token and can only see its own jobs. Anonymous tabs share five minutes of listen-only clones per IP each UTC day; signing in gives 15 minutes per day, downloadable history and permanent account deletion.
- **Audio expires quickly.** Samples and results expire after about a day. Anonymous and API-key job records expire after a day; account-owned history records are kept for 30 days.

## Status

EchoForge is an alpha. It deploys to [AWS](/deploy/aws/), with optional GPU clones.

Chatterbox's code and model weights are licensed **MIT**, so commercial use is allowed. Every clone carries Chatterbox's imperceptible Perth watermark, which marks the audio as AI-generated.

## Where next

- [Quick start](./quick-start): run it locally.
- [Architecture](./architecture): how a clone moves through the system.
- [Using the API](/api/): clone a voice from your own code.
