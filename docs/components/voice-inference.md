# Voice inference

`apps/voice-inference` is a small Python service that runs [Chatterbox](https://github.com/resemble-ai/chatterbox) Multilingual V3 voice cloning, on CPU or on a CUDA GPU (#121). One image has two entrypoints:

- an **HTTP service**, which the API's local launcher calls; and
- a **worker**, which runs one clone per task: an ECS task on AWS, or a Cloud Run job execution on the shelved Google Cloud deployment.

The HTTP service isn't meant to be public.

## HTTP API

| Method | Path        | Description                                                                                                                                    |
| ------ | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/health`   | `200 {"status": "ready"}` once the model is loaded; `503` with `loading` or `failed` (and an `error`) before that. Use it as the startup probe |
| `POST` | `/v1/clone` | Multipart form. Returns the speech as a 16-bit WAV (`audio/wav`, sample rate in `X-Sample-Rate`)                                               |

`/v1/clone` form fields:

| Field               | Required | Description                                                                                                              |
| ------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------ |
| `voice_sample`      | yes      | WAV, FLAC, OGG or MP3, at most `VOICE_SAMPLE_MAX_BYTES`. Chatterbox uses up to about the first 10 seconds of it          |
| `text`              | yes      | At most `MAX_TEXT_CHARS` characters                                                                                      |
| `language`          | no       | One of `ar da de el en es fi fr he hi it ko ms nl no pl pt ru sv sw tr zh`, default `en`                                 |
| `expressiveness`    | no       | Chatterbox `exaggeration`, `0.25` to `2.0`, default `0.5`                                                                |
| `pacing`            | no       | Chatterbox `cfg_weight`, `0` to `1.0`, default `0.5`                                                                     |
| `sample_transcript` | no       | Accepted and ignored: Chatterbox needs no transcript of the sample                                                       |
| `speed`             | no       | `0.5` to `2.0`. Accepted and ignored: Chatterbox has no speed setting, so use `pacing`                                   |

Errors: `400` invalid input, `413` oversized sample, `422` missing fields, `503` (with `Retry-After`) while the model loads, `500` if inference fails. Request text is never logged.

One instance runs one clone at a time, because CPU inference already uses every core.

## Worker

`python -m voice_inference.worker` does one clone:

1. Claims the `JOB_ID` document, with `CLOUD_RUN_EXECUTION` as the owner. A lost claim publishes nothing and exits 0.
2. Downloads the sample and checks `VOICE_SAMPLE_MAX_BYTES` again.
3. Conditions Chatterbox on the sample once (its first 10 seconds for the speech decoder, 6 for the text-to-speech model), with the job's `expressiveness`. Jobs written before #121 have no sliders and get the defaults.
4. Splits the text at sentence ends into pieces of at most `VOICE_CHUNK_MAX_CHARS` (`chunking.py`; CJK characters count 3), because one Chatterbox generation stops at about 40 seconds of speech. A sentence that is still too long is split at commas, then between words.
5. Generates each piece in turn on `TORCH_NUM_THREADS` threads, with the job's `language` and `pacing`, and joins them with the 0.15-second crossfade in `assemble.py`, the same one that joins the parts of a split clone.
6. Uploads the WAV to the samples bucket under `voice_results/`.

There is no transcription stage any more: Chatterbox doesn't need to know what the sample says.

While it runs, the worker writes a heartbeat straight to the job store every 30 seconds and publishes ordered events: on AWS to the `JOB_EVENTS_QUEUE_URL` FIFO queue with `jobId` as the message group, and on the shelved Google Cloud deployment to `JOB_EVENTS_TOPIC` with `jobId` as the ordering key. Events are the source of truth for job state: the API's event handler applies stages and progress. The worker writes only its claim, the heartbeat, and a fallback result when a final event still can't be published after retries.

A part of a split clone writes its own heartbeat too, `partHeartbeats.<i>` (#132). Each heartbeat returns the job, and between pieces the worker reads the job's status again, at most every `VOICE_JOB_STATUS_CHECK_SECONDS` (10). Once another part or the sweep has failed the job, the worker stops at the next piece, drops the pieces it hasn't started, and exits without uploading or publishing anything. It does the same before generating if the job failed while the model loaded. See [When a part fails](/performance/#when-a-part-fails).

Events follow [`docs/job-event-schema.json`](https://github.com/Aja-s-Org/EchoForge/blob/main/docs/job-event-schema.json); the job document follows [`docs/job-schema.json`](https://github.com/Aja-s-Org/EchoForge/blob/main/docs/job-schema.json). Request text is never logged or written into event errors.

## Model files

Nothing is downloaded from Hugging Face at runtime (`HF_HUB_OFFLINE=1` and `TRANSFORMERS_OFFLINE=1`). At startup the service copies everything under `MODEL_BUCKET` into `MODEL_DIR`, skipping files already there with the same size. With `MODEL_BUCKET` unset it reads whatever is in `MODEL_DIR`, so a read-only mount works too.

```text
chatterbox/t3_mtl23ls_v3.safetensors             Multilingual V3 text-to-speech model (~2.1 GB)
chatterbox/s3gen.pt                              speech decoder (~1.1 GB)
chatterbox/ve.pt                                 voice encoder
chatterbox/grapheme_mtl_merged_expanded_v1.json  text tokenizer
chatterbox/models--ResembleAI--chatterbox/       Hugging Face cache holding Cangjie5_TC.json,
                                                 which Chinese needs
```

`models.json` pins each of these to one commit of [`ResembleAI/chatterbox`](https://huggingface.co/ResembleAI/chatterbox) and names the bucket prefix, `models/v2` since #121 (`models/v1` holds the F5-TTS files, kept for rollback). To fill a bucket:

```bash
MODEL_BUCKET=s3://BUCKET/models/v2 npx nx run voice-inference:stage-models   # AWS
MODEL_BUCKET=gs://BUCKET/models/v2 npx nx run voice-inference:stage-models   # Google Cloud (shelved)
```

This downloads about 3.2 GB into `dist/models-staging`, arranges it in the layout above, and uploads whatever the bucket doesn't already have. It needs write access to the bucket: `gcloud auth application-default login` for `gs://`, or an AWS profile (`AWS_PROFILE`) for `s3://`. On AWS, `terraform output -raw models_bucket_name` in `infrastructure/aws` gives the bucket. A release deploy stages the prefix itself, before it rolls out the images (`stage-models-aws.yml`).

Why the shelved Google Cloud deployment copies the files instead of mounting them is on [Performance › Model access](/performance/#model-access-copy-or-mount).

::: info Model licences and watermark
Chatterbox's code and the `ResembleAI/chatterbox` weights are MIT (© 2025 Resemble AI), so commercial use is allowed. EchoForge's own code is ISC. Japanese is not offered: its kanji reading needs `pykakasi`, which is GPL-3.0, so the images leave it out. Hebrew is read without added diacritics (niqqud) and Russian without stress marks: Chatterbox adds them only when the optional `dicta_onnx` and `russian_text_stresser` packages are installed, and the images leave both out, so the model guesses vowels and stress from plain text.

Every clone carries Resemble AI's [Perth](https://github.com/resemble-ai/Perth) watermark, an imperceptible mark that identifies the audio as AI-generated. It stays on: the worker refuses to start if the watermarker is missing.
:::

## Configuration

| Variable                                                        | Default                |                                                                                                                                                                                                         |
| --------------------------------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MODEL_BUCKET`                                                  | none                   | `gs://bucket/prefix` or `s3://bucket/prefix` to copy model files from. Unset to use files already in `MODEL_DIR`                                                                                        |
| `MODEL_DIR`                                                     | `/models`              | Local model directory                                                                                                                                                                                   |
| `CHATTERBOX_DIR`                                                | `MODEL_DIR/chatterbox` | Where the Chatterbox files are                                                                                                                                                                          |
| `VOICE_CHUNK_MAX_CHARS`                                         | `250`                  | Longest piece of text per Chatterbox generation (CJK characters count 3)                                                                                                                                |
| `VOICE_DEVICE`                                                  | `cpu`                  | `cuda` on GPU workers                                                                                                                                                                                   |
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

## Chatterbox version

`chatterbox.json` pins the Chatterbox source by version, commit SHA and archive SHA-256. Multilingual V3 is newer than the last PyPI release (0.1.7), so the pin is a commit of [`resemble-ai/chatterbox`](https://github.com/resemble-ai/chatterbox), whose `pyproject.toml` still says 0.1.7. The cached `fetch-chatterbox` and `build-chatterbox` Nx targets download that commit's source archive from GitHub, reject it if the checksum doesn't match, and build a wheel into `dist/third_party/chatterbox/wheel` for the Dockerfiles to install.

The Dockerfiles install the wheel with `--no-deps`. Its declared dependencies pin an old `torch` and pull in `gradio` and the GPL-3.0 `pykakasi`, so `requirements.txt` lists what the worker needs instead: `torch`/`torchaudio` 2.6.0 from the PyTorch CPU or CUDA 12.6 index, and the rest pinned. All of it has wheels for x86_64 and arm64 except `antlr4-python3-runtime`, a pure-Python sdist that `omegaconf` needs.

Chatterbox's upstream says it is no longer maintained, so the pin doesn't move on its own. To upgrade:

1. Change `version` and `commit`, and clear `sha256`.
2. Run `npx nx run voice-inference:fetch-chatterbox` to print the new archive's checksum.
3. Pin it.

`node apps/voice-inference/scripts/chatterbox.mjs install` builds the wheel and installs it, without its dependencies, into the current Python environment, for running Chatterbox locally.

## Development

```bash
# Tests (Chatterbox and PyTorch are stubbed; needs python3-venv)
npx nx run voice-inference:test-python

# Image (builds the pinned Chatterbox wheel first). The only configuration, gcp,
# tags it for the shelved Google Cloud registry; AWS images are built by deploy-aws.yml
npx nx run voice-inference:docker-build -c gcp
```

To run it with real weights, put them in a directory with the layout above, mount it at `/models`, and leave `MODEL_BUCKET` unset.
