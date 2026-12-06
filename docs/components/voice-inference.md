# Voice inference

`apps/voice-inference` is a small Python service that runs [F5-TTS](https://github.com/SWivid/F5-TTS) voice cloning on CPU. One image has two entrypoints:

- an **HTTP service**, which the API's local launcher calls; and
- a **worker**, which runs one clone per task: an ECS task on AWS, or a Cloud Run job execution on the shelved Google Cloud deployment.

The HTTP service isn't meant to be public.

## HTTP API

| Method | Path        | Description                                                                                                                                    |
| ------ | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/health`   | `200 {"status": "ready"}` once the model is loaded; `503` with `loading` or `failed` (and an `error`) before that. Use it as the startup probe |
| `POST` | `/v1/clone` | Multipart form. Returns the speech as a 16-bit WAV (`audio/wav`, sample rate in `X-Sample-Rate`)                                               |

`/v1/clone` form fields:

| Field               | Required | Description                                                                                                        |
| ------------------- | -------- | ------------------------------------------------------------------------------------------------------------------ |
| `voice_sample`      | yes      | WAV, FLAC, OGG or MP3, at most `VOICE_SAMPLE_MAX_BYTES`. F5-TTS uses up to about 12 seconds of it                  |
| `text`              | yes      | At most `MAX_TEXT_CHARS` characters                                                                                |
| `sample_transcript` | no       | What `voice_sample` says. Only for samples of about 12 seconds or less; longer ones have it dropped with a warning |
| `speed`             | no       | `0.5` to `2.0`, default `1.0`                                                                                      |

Errors: `400` invalid input, `413` oversized sample, `422` missing fields, `503` (with `Retry-After`) while the model loads, `500` if inference fails. Request text is never logged.

One instance runs one clone at a time, because CPU inference already uses every core.

## Worker

`python -m voice_inference.worker` does one clone:

1. Claims the `JOB_ID` document, with `CLOUD_RUN_EXECUTION` as the owner. A lost claim publishes nothing and exits 0.
2. Downloads the sample and checks `VOICE_SAMPLE_MAX_BYTES` again.
3. Clips it with F5-TTS's own preprocessing.
4. Transcribes the clip once with Whisper, unless a usable `sampleTranscript` was given (only for samples of about 12 seconds or less).
5. Generates the WAV, one F5-TTS chunk at a time on `TORCH_NUM_THREADS` threads.
6. Uploads it to the samples bucket under `voice_results/`.

While it runs, the worker writes a heartbeat straight to the job store every 30 seconds and publishes ordered events: on AWS to the `JOB_EVENTS_QUEUE_URL` FIFO queue with `jobId` as the message group, and on the shelved Google Cloud deployment to `JOB_EVENTS_TOPIC` with `jobId` as the ordering key. Events are the source of truth for job state: the API's event handler applies stages and progress. The worker writes only its claim, the heartbeat, and a fallback result when a final event still can't be published after retries.

A part of a split clone writes its own heartbeat too, `partHeartbeats.<i>` (#132). Each heartbeat returns the job, and between chunks the worker reads the job's status again, at most every `VOICE_JOB_STATUS_CHECK_SECONDS` (10). Once another part or the sweep has failed the job, the worker stops at the next chunk boundary, drops the chunks it hasn't started, and exits without uploading or publishing anything. It does the same before generating if the job failed while the model loaded. See [When a part fails](/performance/#when-a-part-fails).

Events follow [`docs/job-event-schema.json`](https://github.com/Aja-s-Org/EchoForge/blob/main/docs/job-event-schema.json); the job document follows [`docs/job-schema.json`](https://github.com/Aja-s-Org/EchoForge/blob/main/docs/job-schema.json). Request text is never logged or written into event errors.

## Model files

Nothing is downloaded from Hugging Face at runtime (`HF_HUB_OFFLINE=1` and `TRANSFORMERS_OFFLINE=1`). At startup the service copies everything under `MODEL_BUCKET` into `MODEL_DIR`, skipping files already there with the same size. With `MODEL_BUCKET` unset it reads whatever is in `MODEL_DIR`, so a read-only mount works too.

```text
f5-tts/model.safetensors   F5-TTS checkpoint
f5-tts/vocab.txt           F5-TTS vocabulary
vocos/config.yaml          Vocos vocoder
vocos/pytorch_model.bin
huggingface/               Hugging Face cache with openai/whisper-large-v3-turbo,
                           used when a request has no sample_transcript
```

`models.json` pins each of these to a Hugging Face commit. To fill a bucket:

```bash
MODEL_BUCKET=s3://BUCKET/models/v1 npx nx run voice-inference:stage-models   # AWS
MODEL_BUCKET=gs://BUCKET/models/v1 npx nx run voice-inference:stage-models   # Google Cloud (shelved)
```

This downloads about 3 GB into `dist/models-staging`, arranges it in the layout above, and uploads whatever the bucket doesn't already have. It needs write access to the bucket: `gcloud auth application-default login` for `gs://`, or an AWS profile (`AWS_PROFILE`) for `s3://`. On AWS, `terraform output model_bucket_uri` in `infrastructure/aws` gives the URI.

Why the shelved Google Cloud deployment copies the files instead of mounting them is on [Performance › Model access](/performance/#model-access-copy-or-mount).

::: warning Model licences
The F5-TTS checkpoint is licensed **CC-BY-NC-4.0**, which allows non-commercial use only. Vocos and Whisper are MIT. EchoForge's own code is ISC.
:::

## Configuration

| Variable                                                        | Default                |                                                                                                                                                                                                         |
| --------------------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MODEL_BUCKET`                                                  | none                   | `gs://bucket/prefix` or `s3://bucket/prefix` to copy model files from. Unset to use files already in `MODEL_DIR`                                                                                        |
| `MODEL_DIR`                                                     | `/models`              | Local model directory                                                                                                                                                                                   |
| `F5TTS_MODEL`                                                   | `F5TTS_v1_Base`        | F5-TTS model config name                                                                                                                                                                                |
| `F5TTS_CKPT_FILE`, `F5TTS_VOCAB_FILE`, `VOCODER_DIR`, `HF_HOME` | under `MODEL_DIR`      | Override individual paths                                                                                                                                                                               |
| `VOICE_SAMPLE_MAX_BYTES`                                        | `52428800`             | Shared with the API                                                                                                                                                                                     |
| `MAX_TEXT_CHARS`                                                | `5000`                 | Longest accepted text                                                                                                                                                                                   |
| `PORT`                                                          | `8080`                 | HTTP port (Cloud Run sets this)                                                                                                                                                                         |
| `JOB_ID`                                                        | none                   | Worker only: the job document to claim                                                                                                                                                                  |
| `CLOUD_RUN_EXECUTION`                                           | none                   | Worker only: claim owner. `VOICE_JOB_EXECUTION_NAME` works locally                                                                                                                                      |
| `GOOGLE_CLOUD_PROJECT`                                          | none                   | Google Cloud only (shelved): project hosting Firestore and Pub/Sub                                                                                                                                      |
| `FIRESTORE_COLLECTION`                                          | `voice-jobs`           | Google Cloud only (shelved): job document collection                                                                                                                                                    |
| `DYNAMODB_TABLE`                                                | `echoforge-voice-jobs` | DynamoDB jobs table                                                                                                                                                                                     |
| `DYNAMODB_ENDPOINT`, `AWS_ENDPOINT_URL`                         | none                   | DynamoDB Local only                                                                                                                                                                                     |
| `AWS_REGION`, `AWS_DEFAULT_REGION`                              | deployment region      | DynamoDB region                                                                                                                                                                                         |
| `JOB_EVENTS_TOPIC`                                              | `job-events`           | Google Cloud only (shelved): Pub/Sub topic for ordered progress events                                                                                                                                  |
| `ECHOFORGE_SAMPLES_BUCKET`                                      | none                   | Bucket holding samples and `voice_results/`                                                                                                                                                             |
| `CLOUD_PROVIDER`                                                | `gcp`                  | AWS sets `aws`, which reads and writes samples and results in S3 instead of Cloud Storage, and publishes events to `JOB_EVENTS_QUEUE_URL`. The `gcp` default is for the shelved Google Cloud deployment |
| `JOB_EVENTS_QUEUE_URL`                                          | none                   | AWS only: the `job-events` SQS FIFO queue (`terraform output job_queue_urls`). Events use `jobId` as the message group                                                                                  |
| `JOB_STORE`                                                     | `firestore`            | `dynamodb` on AWS; `memory` for local runs. The `firestore` default is for the shelved Google Cloud deployment                                                                                          |
| `VOICE_JOB_HEARTBEAT_SECONDS`                                   | `30`                   | Heartbeat interval                                                                                                                                                                                      |
| `JOB_EVENT_MIN_INTERVAL_SECONDS`                                | `3`                    | Minimum gap between generation events                                                                                                                                                                   |
| `TORCH_NUM_THREADS`                                             | CPU limit              | Set to the job's vCPU count                                                                                                                                                                             |

## F5-TTS version

`f5-tts.json` pins the F5-TTS release by tag, commit SHA and archive SHA-256. The cached `fetch-f5-tts` and `build-f5-tts` Nx targets download that commit's source archive from GitHub, reject it if the checksum doesn't match, and build a wheel into `dist/third_party/f5-tts/wheel` for the Dockerfile to install.

To upgrade:

1. Change `version` and `commit`, and clear `sha256`.
2. Run `npx nx run voice-inference:fetch-f5-tts` to print the new archive's checksum.
3. Pin it.

`node apps/voice-inference/scripts/f5-tts.mjs install` builds the wheel and installs it into the current Python environment, for running F5-TTS locally.

## Development

```bash
# Tests (F5-TTS is stubbed; needs python3-venv)
npx nx run voice-inference:test-python

# Image (builds the pinned f5-tts wheel first). The only configuration, gcp,
# tags it for the shelved Google Cloud registry; AWS images are built by deploy-aws.yml
npx nx run voice-inference:docker-build -c gcp
```

To run it with real weights, put them in a directory with the layout above, mount it at `/models`, and leave `MODEL_BUCKET` unset.
