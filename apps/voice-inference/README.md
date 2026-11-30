# voice-inference

A small Python service that runs [F5-TTS](https://github.com/SWivid/F5-TTS) voice cloning on CPU behind an HTTP API. The same image also contains a Cloud Run job entrypoint that runs one clone per execution. `backend-api` sends it clone jobs; the HTTP service isn't meant to be public.

## API

| Method | Path | Description |
|---|---|---|
| `GET` | `/health` | `200 {"status": "ready"}` once the model is loaded; `503` with `loading` or `failed` (and an `error`) before that. Use it as the startup probe. |
| `POST` | `/v1/clone` | Multipart form, returns the generated speech as a 16-bit WAV (`audio/wav`, sample rate in `X-Sample-Rate`). |

`/v1/clone` form fields:

| Field | Required | Description |
|---|---|---|
| `voice_sample` | yes | Audio file of the voice to clone (WAV, FLAC, OGG or MP3), at most `VOICE_SAMPLE_MAX_BYTES`. F5-TTS uses up to about 12 seconds of it. |
| `text` | yes | Text to speak, at most `MAX_TEXT_CHARS` characters. |
| `sample_transcript` | no | What is said in `voice_sample`. Only use it for samples of about 12 seconds or less; longer samples have it dropped with a warning and are transcribed from the clipped audio instead. |
| `speed` | no | Speaking speed, `0.5` to `2.0` (default `1.0`). |

Errors: `400` for invalid input, `413` for an oversized sample, `422` for missing fields, `503` (with `Retry-After`) while the model loads, `500` if inference fails. Request text is never logged.

One instance runs one clone at a time; CPU inference already uses every core.

## Cloud Run job

`python -m voice_inference.worker` claims the `JOB_ID` document with
`CLOUD_RUN_EXECUTION` as `executionName`, then downloads the sample, re-checks
`VOICE_SAMPLE_MAX_BYTES`, clips it with F5-TTS's own preprocessing and
transcribes that clip once with Whisper when no usable `sampleTranscript` was
supplied (honouring `language` without a second pass), generates the WAV and
uploads it to the samples bucket. A supplied transcript skips Whisper and its
`transcribing` event, but only for samples of about 12 seconds or less: longer
samples drop the transcript with a warning so it cannot be paired with the
clipped audio. A lost claim publishes nothing and exits 0. The worker heartbeats
straight to Firestore every 30 seconds and publishes ordered events to
`JOB_EVENTS_TOPIC` using `jobId` as the Pub/Sub ordering key.

Events are the source of truth for job state: the worker does not write stages
or progress to Firestore. #32's event handler owns those updates (including
`lastEventSeq`). Only the claim, the heartbeat and a final fallback are written
by the worker; the fallback runs when a terminal event still cannot be published
after retries. Events use
[`docs/job-event-schema.json`](../../docs/job-event-schema.json) and the job
document uses [`docs/job-schema.json`](../../docs/job-schema.json). Request text
is never logged or written into event errors. Generation uses one F5-TTS chunk
at a time on top of PyTorch's `TORCH_NUM_THREADS` threads.

## Model files

At startup the service copies everything under `MODEL_BUCKET` into `MODEL_DIR` (skipping files that are already there with the same size), then loads the model. Nothing is downloaded from Hugging Face at runtime (`HF_HUB_OFFLINE=1` in the image), so the bucket must contain:

```
f5-tts/model.safetensors   F5-TTS checkpoint
f5-tts/vocab.txt           F5-TTS vocabulary
vocos/config.yaml          Vocos vocoder
vocos/pytorch_model.bin
huggingface/               Hugging Face cache with openai/whisper-large-v3-turbo,
                           used when a request has no sample_transcript
```

At startup the worker copies everything under `MODEL_BUCKET` into `MODEL_DIR`;
leaving `MODEL_BUCKET` unset instead reads files already in `MODEL_DIR`, so a
read-only Cloud Storage FUSE mount also works. The GCP job kept the copy path
after the #43 deployed A/B (see `infrastructure/gcp/README.md`).
`HF_HUB_OFFLINE=1` and `TRANSFORMERS_OFFLINE=1` prevent network lookups either
way.

Local comparison in the built image (4 vCPU / 16 GiB, staged models, one clone
with Whisper transcription), seconds:

| Model access | Stage | Load | Transcribe | Generate | Peak memory |
|---|---:|---:|---:|---:|---:|
| Copy at startup | 24.4 | 6.6 | 18.6 | 68.4 | 6.54 GiB |
| Mounted read-only tree | 0 | 10.7 | 21.7 | 68.1 | 6.54 GiB |

The mounted run used a local bind mount, not GCS FUSE: it is an optimistic proxy
for a warm cache and omits Cloud Storage network latency. The deployed GCP A/B
reversed that: copying took 25 s and loaded in seconds, while GCS FUSE needed
6–7 minutes to load F5-TTS and 9–12 minutes to load Whisper. GCP therefore
keeps `MODEL_BUCKET`; the mount remains an option for runs where the files are
already in `MODEL_DIR`.

`models.json` pins each of these to a Hugging Face commit. To fill a bucket:

```bash
MODEL_BUCKET=gs://BUCKET/models/v1 npx nx run voice-inference:stage-models
```

This downloads about 3 GB into `dist/models-staging`, arranges it in the layout above (Whisper as a Hugging Face cache snapshot, so it loads offline), and uploads whatever isn't already in the bucket. It needs `gcloud auth application-default login` with write access to the bucket. The F5-TTS checkpoint is licensed CC-BY-NC-4.0 (non-commercial); Vocos and Whisper are MIT.

## Configuration

| Variable | Default | |
|---|---|---|
| `MODEL_BUCKET` | none | `gs://bucket/prefix` to copy model files from. Unset to use files already in `MODEL_DIR`. |
| `MODEL_DIR` | `/models` | Local model directory. |
| `F5TTS_MODEL` | `F5TTS_v1_Base` | F5-TTS model config name. |
| `F5TTS_CKPT_FILE`, `F5TTS_VOCAB_FILE`, `VOCODER_DIR`, `HF_HOME` | under `MODEL_DIR` | Override individual paths. |
| `VOICE_SAMPLE_MAX_BYTES` | `52428800` | Largest accepted voice sample, shared with the API's signed uploads and clone checks. |
| `MAX_TEXT_CHARS` | `5000` | Longest accepted text. |
| `PORT` | `8080` | HTTP port (Cloud Run sets this). |
| `JOB_ID` | none | Worker only: job document to claim. |
| `CLOUD_RUN_EXECUTION` | none | Worker only: claim owner; `VOICE_JOB_EXECUTION_NAME` works locally. |
| `GOOGLE_CLOUD_PROJECT` | none | Project hosting Firestore and Pub/Sub. |
| `FIRESTORE_COLLECTION` | `voice-jobs` | Job document collection. |
| `JOB_EVENTS_TOPIC` | `job-events` | Pub/Sub topic for ordered progress events. |
| `ECHOFORGE_SAMPLES_BUCKET` | none | Bucket holding samples and `voice_results/`. |
| `JOB_STORE` | `firestore` | `memory` is available for local runs. |
| `VOICE_JOB_HEARTBEAT_SECONDS` | `30` | Direct-to-store heartbeat interval. |
| `JOB_EVENT_MIN_INTERVAL_SECONDS` | `3` | Minimum gap between generation events. |
| `TORCH_NUM_THREADS` | CPU limit | Set to the Cloud Run job's vCPU count. |

## F5-TTS version

`f5-tts.json` pins the F5-TTS release by tag, commit SHA and archive SHA-256. The cached `fetch-f5-tts` and `build-f5-tts` Nx targets download that commit's source archive from GitHub (rejecting it if the checksum doesn't match) and build a wheel into `dist/third_party/f5-tts/wheel`, which the Dockerfile installs. To upgrade, change `version` and `commit`, clear `sha256`, run `npx nx run voice-inference:fetch-f5-tts` to print the new archive's checksum, and pin it.

`node apps/voice-inference/scripts/f5-tts.mjs install` builds the wheel and pip-installs it into the current Python environment, for running F5-TTS locally.

## Development

```bash
# Tests (F5-TTS is stubbed; needs python3-venv)
npx nx run voice-inference:test-python

# Image (builds the pinned f5-tts wheel first)
npx nx run voice-inference:docker-build -c gcp
```

To run it locally with real weights, put them in a directory with the layout above and start the image with that directory mounted at `/models` and `MODEL_BUCKET` unset.
