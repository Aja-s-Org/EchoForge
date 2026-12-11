# Voice inference

`apps/voice-inference` is a small Python service that runs [Chatterbox](https://github.com/resemble-ai/chatterbox) Multilingual V3 voice cloning, on CPU or on a CUDA GPU (#121), and the four [enhancement](/api/enhance) modes (#162). One image has two entrypoints:

- an **HTTP service**, which the API's local launcher calls; and
- a **worker**, which runs one clone or one enhancement per ECS task.

The HTTP service isn't meant to be public.

## HTTP API

| Method | Path        | Description                                                                                                                                    |
| ------ | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/health`   | `200 {"status": "ready"}` once the model is loaded; `503` with `loading` or `failed` (and an `error`) before that. Use it as the startup probe |
| `POST` | `/v1/clone` | Multipart form. Returns the speech as a 16-bit WAV (`audio/wav`, sample rate in `X-Sample-Rate`)                                               |

`/v1/clone` form fields:

| Field               | Required | Description                                                                                                     |
| ------------------- | -------- | --------------------------------------------------------------------------------------------------------------- |
| `voice_sample`      | yes      | WAV, FLAC, OGG or MP3, at most `VOICE_SAMPLE_MAX_BYTES`. Chatterbox uses up to about the first 10 seconds of it |
| `text`              | yes      | At most `MAX_TEXT_CHARS` characters                                                                             |
| `language`          | no       | One of `ar da de el en es fi fr he hi it ko ms nl no pl pt ru sv sw tr zh`, default `en`                        |
| `expressiveness`    | no       | Chatterbox `exaggeration`, `0.25` to `2.0`, default `0.5`                                                       |
| `pacing`            | no       | Chatterbox `cfg_weight`, `0` to `1.0`, default `0.5`                                                            |
| `sample_transcript` | no       | Accepted and ignored: Chatterbox needs no transcript of the sample                                              |
| `speed`             | no       | `0.5` to `2.0`. Accepted and ignored: Chatterbox has no speed setting, so use `pacing`                          |

Errors: `400` invalid input, `413` oversized sample, `422` missing fields, `503` (with `Retry-After`) while the model loads, `500` if inference fails. Request text is never logged.

One instance runs one clone at a time, because CPU inference already uses every core.

`POST /v1/enhance` (#162) enhances a recording instead: form fields `audio` (the file, at most `VOICE_SAMPLE_MAX_BYTES`), `mode` (`denoise` by default, `strong_denoise` (#168), `remove_music` (#169), or `restore` (#170)), `sample_rate` (`16000`, `22050`, `24000`, `44100` or `48000`, the default) and `max_duration_seconds` (optional; a longer recording gets `400`). It returns a 16-bit WAV with `X-Sample-Rate` and `X-Input-Duration-Ms`, the recording's length, which the API charges credits from. Each mode's model loads on its first enhancement, not at startup, so a service that only clones never loads one. Errors: `400` invalid input, `413` oversized file, `500` if the model can't load or enhancement fails.

## Worker

`python -m voice_inference.worker` does one job. For a clone:

1. Claims the `JOB_ID` document, with `VOICE_JOB_EXECUTION_NAME` as the owner. A lost claim publishes nothing and exits 0.
2. Downloads the sample and checks `VOICE_SAMPLE_MAX_BYTES` again. For a job with `sampleCleanup.mode: "denoise"` (#163), it copies and loads the shared DeepFilterNet3 model, denoises at most the first ten seconds, trims silence, normalises loudness, and writes a temporary WAV. The original upload is untouched. Split clone tasks each prepare their local sample before conditioning.
3. Conditions Chatterbox on the original or temporary cleaned sample once (its first 10 seconds for the speech decoder, 6 for the text-to-speech model), with the job's `expressiveness`. Jobs written before #121 have no sliders and get the defaults.
4. Splits the text at sentence ends into pieces of at most `VOICE_CHUNK_MAX_CHARS` (`chunking.py`; CJK characters count 3), because one Chatterbox generation stops at about 40 seconds of speech. A sentence that is still too long is split at commas, then between words.
5. Generates each piece in turn on `TORCH_NUM_THREADS` threads, with the job's `language` and `pacing`, and joins them with the 0.15-second crossfade in `assemble.py`, the same one that joins the parts of a split clone.
6. Uploads the WAV to the samples bucket under `voice_results/`.

There is no transcription stage any more: Chatterbox doesn't need to know what the sample says.

A job with `kind: "enhance"` (#162) is an enhancement, not a clone. The worker copies only the mode's own model directory from `MODEL_BUCKET`, loads it on `TORCH_NUM_THREADS` threads, downloads the recording, and checks that it is no more than 5% and a second longer than the job's `enhancement.durationSeconds`, which credits were reserved from. It resamples mono audio to the mode's model rate, processes it in bounded-memory chunks and uploads a 16-bit WAV at the job's `sampleRate` under `voice_results/`. `remove_music` (#169) uses Mel-Band RoFormer at 44.1 kHz and separates 8-second subsegments with a 0.8 s crossfade. `restore` (#170) uses Resemble Enhance at 44.1 kHz, running one upstream 30-second segment at a time through `enhance.py`'s overlap-add instead of accumulating every segment output in memory. Chunking keeps working memory bounded: see [Voice enhancement](/performance/enhancement). An enhancement is one task, never split into parts, and it claims, heartbeats and publishes events as a clone does.

Each mode's chunking, in `enhance.py`:

| Mode             | Model, rate                 | Chunks                                                                              |
| ---------------- | --------------------------- | ----------------------------------------------------------------------------------- |
| `denoise`        | DeepFilterNet3, 48 kHz      | 30 s, 3 s warm-up, 0.5 s crossfade                                                  |
| `strong_denoise` | MossFormer2_SE_48K, 48 kHz  | 19 s, 1 s crossfade                                                                 |
| `remove_music`   | Mel-Band RoFormer, 44.1 kHz | 30 s, 3 s warm-up, 0.5 s crossfade; 8 s segments with a 0.8 s crossfade inside each |
| `restore`        | Resemble Enhance, 44.1 kHz  | 29 s, 1 s crossfade                                                                 |

**CPU or GPU (#186).** The worker code is the same on both tasks: the model loads on `VOICE_DEVICE`, which is `cpu` on the Fargate task and `cuda` in the GPU image. The API decides where a job runs ([GPU routing](/api/enhance#gpu-routing)): `strong_denoise`, `remove_music` and `restore` can be sent to the GPU task, and `denoise` never is. On CUDA, `remove_music` runs in half precision. The GPU image build checks that the three heavy modes' model code imports; it does not install DeepFilterNet, so `denoise` and sample cleanup run only on the CPU task.

Sample cleanup uses that same `clean_sample_file` implementation and model but is a clone option, off by default. Its quote is 0.25 credit seconds per processed sample second (up to ten), and the completed event reports the actual cleaned duration for settlement. The API adds five seconds to the CPU clone estimate, from the [AWS measurement](/performance/sample-cleanup#time) (#175).

While it runs, the worker writes a heartbeat straight to the job store every 30 seconds and publishes ordered events to the `JOB_EVENTS_QUEUE_URL` FIFO queue with `jobId` as the message group. Events are the source of truth for job state: the API's event handler applies stages and progress. The worker writes only its claim, the heartbeat, and a fallback result when a final event still can't be published after retries.

A part of a split clone writes its own heartbeat too, `partHeartbeats.<i>` (#132). Each heartbeat returns the job, and between pieces the worker reads the job's status again, at most every `VOICE_JOB_STATUS_CHECK_SECONDS` (10). Once another part or the sweep has failed the job, the worker stops at the next piece, drops the pieces it hasn't started, and exits without uploading or publishing anything. It does the same before generating if the job failed while the model loaded. See [When a part fails](/performance/#when-a-part-fails).

Events follow [`docs/job-event-schema.json`](https://github.com/Aja-s-Org/EchoForge/blob/main/docs/job-event-schema.json); the job document follows [`docs/job-schema.json`](https://github.com/Aja-s-Org/EchoForge/blob/main/docs/job-schema.json). Request text is never logged or written into event errors.

## Model files

Nothing is downloaded from Hugging Face at runtime (`HF_HUB_OFFLINE=1` and `TRANSFORMERS_OFFLINE=1`). At startup the service copies everything under `MODEL_BUCKET` into `MODEL_DIR`, skipping files already there with the same size. A clone job on the AWS worker copies the same, except the enhancement-only model directories (`melbandroformer/`, `mossformer2_se/`, `resemble_enhance/`); it keeps `deepfilternet/` for sample cleanup. With `MODEL_BUCKET` unset it reads whatever is in `MODEL_DIR`, so a read-only mount works too.

```text
chatterbox/t3_mtl23ls_v3.safetensors             Multilingual V3 text-to-speech model (~2.1 GB)
chatterbox/s3gen.pt                              speech decoder (~1.1 GB)
chatterbox/ve.pt                                 voice encoder
chatterbox/grapheme_mtl_merged_expanded_v1.json  text tokenizer
chatterbox/models--ResembleAI--chatterbox/       Hugging Face cache holding Cangjie5_TC.json,
                                                 which Chinese needs
deepfilternet/DeepFilterNet3/                    DeepFilterNet3 config.ini and checkpoint
                                                 for enhancement (~8 MB, #162)
deepfilternet/LICENSE-MIT, LICENSE-APACHE        its licence texts
melbandroformer/MelBandRoformer.ckpt             Mel-Band RoFormer vocals for remove_music
                                                  (~913 MB, #169)
melbandroformer/README.md                        its model card, the MIT licence record
resemble_enhance/enhancer_stage2/ds/G/default/    Resemble Enhance generative restoration
  mp_rank_00_model_states.pt                     checkpoint (~713 MB, #170)
resemble_enhance/hparams.yaml, ds/G/latest        config and checkpoint marker for Resemble Enhance
resemble_enhance/README.md, LICENSE               model card and MIT notice for weights
```

`models.json` pins each Chatterbox file to one commit of [`ResembleAI/chatterbox`](https://huggingface.co/ResembleAI/chatterbox) and names the bucket prefix, `models/v2` since #121 (`models/v1` holds legacy model files for pre-Chatterbox releases and is kept only for rollback). The DeepFilterNet3 entries are pinned by URL and sha256 instead: the release zip from [`Rikorose/DeepFilterNet`](https://github.com/Rikorose/DeepFilterNet) at one commit, unpacked into the layout above, with the licence files from the same commit. The Mel-Band RoFormer checkpoint is pinned from [`KimberleyJSN/melbandroformer`](https://huggingface.co/KimberleyJSN/melbandroformer) at revision `ac9b061`, the first whose model card says MIT. Resemble Enhance's checkpoint and config files are pinned to revision `4e3510ce`; its model card and MIT notice are staged alongside the checkpoint. To fill a bucket:

```bash
MODEL_BUCKET=s3://BUCKET/models/v2 npx nx run voice-inference:stage-models
```

This downloads about 4.8 GB into `dist/models-staging`, arranges it in the layout above, and uploads whatever the bucket doesn't already have. It needs write access to the bucket through an AWS profile (`AWS_PROFILE`). In `infrastructure/aws`, `terraform output -raw model_bucket_uri` gives the bucket URI. A release deploy stages the prefix itself, before it rolls out the images (`stage-models-aws.yml`).

The worker copies the model files at task startup; the startup tradeoff is in [AWS cost › Model startup tradeoff](/deploy/aws/cost#model-startup-tradeoff).

::: info Model licences and watermark
Chatterbox's code and the `ResembleAI/chatterbox` weights are MIT (© 2025 Resemble AI), so commercial use is allowed. EchoForge's own code is ISC. Japanese is not offered: its kanji reading needs `pykakasi`, which is GPL-3.0, so the images leave it out. Hebrew is read without added diacritics (niqqud) and Russian without stress marks: Chatterbox adds them only when the optional `dicta_onnx` and `russian_text_stresser` packages are installed, and the images leave both out, so the model guesses vowels and stress from plain text.

DeepFilterNet3's code and weights are MIT or Apache-2.0, at the user's choice; both licence texts are staged with the weights. The CPU image builds its DeepFilterLib wheel from source, since PyPI has no Python 3.12 wheel of DeepFilterLib 0.5.6; the GPU image leaves it out, because `denoise` and sample cleanup run only on the CPU task (the other three modes can run on the GPU and don't need it).

The Mel-Band RoFormer vocal checkpoint (#169) is by Kimberley Jensen and is MIT according to its model card at the pinned revision; earlier revisions said `unknown` and then `gpl-3.0`, and the card names no copyright holder or training data. The code that runs it is ZFTurbo's [Music-Source-Separation-Training](https://github.com/ZFTurbo/Music-Source-Separation-Training) (MIT), vendored at one commit in `src/voice_inference/roformer/` with its licence. HTDemucs was not used: its weights' licence is unclear.

Resemble Enhance's code is MIT (Copyright © 2023 Resemble AI) at the pinned commit. Its weights are labelled MIT in the pinned model card; the training data is not disclosed (accepted by the owner in #170). The model card and the code repository's MIT licence are staged next to the checkpoint.

Every clone carries Resemble AI's [Perth](https://github.com/resemble-ai/Perth) watermark, an imperceptible mark that identifies the audio as AI-generated. It stays on: the worker refuses to start if the watermarker is missing.
:::

## Configuration

| Variable                                | Default                | Description                                                                                                  |
| --------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------ |
| `MODEL_BUCKET`                          | none                   | `s3://bucket/prefix` to copy model files from. Unset to use files already in `MODEL_DIR`                     |
| `MODEL_DIR`                             | `/models`              | Local model directory                                                                                        |
| `CHATTERBOX_DIR`                        | `MODEL_DIR/chatterbox` | Where the Chatterbox files are                                                                               |
| `VOICE_CHUNK_MAX_CHARS`                 | `250`                  | Longest piece of text per Chatterbox generation (CJK characters count 3)                                     |
| `VOICE_DEVICE`                          | `cpu`                  | `cuda` on GPU workers                                                                                        |
| `VOICE_SAMPLE_MAX_BYTES`                | `52428800`             | Shared with the API                                                                                          |
| `MAX_TEXT_CHARS`                        | `5000`                 | Longest accepted text                                                                                        |
| `PORT`                                  | `8080`                 | HTTP port for the in-process service                                                                         |
| `JOB_ID`                                | none                   | Worker only: the job document to claim                                                                       |
| `VOICE_JOB_EXECUTION_NAME`              | none                   | Worker only: claim owner, normally the ECS task ARN                                                          |
| `PART_INDEX`                            | `0`                    | Worker only: part number for a split clone                                                                   |
| `DYNAMODB_TABLE`                        | `echoforge-voice-jobs` | DynamoDB jobs table                                                                                          |
| `DYNAMODB_ENDPOINT`, `AWS_ENDPOINT_URL` | none                   | DynamoDB Local only                                                                                          |
| `AWS_REGION`, `AWS_DEFAULT_REGION`      | deployment region      | DynamoDB and SQS region                                                                                      |
| `ECHOFORGE_SAMPLES_BUCKET`              | none                   | Bucket holding samples and `voice_results/`                                                                  |
| `CLOUD_PROVIDER`                        | `aws`                  | Must be `aws`: reads and writes samples and results in S3 and publishes events to `JOB_EVENTS_QUEUE_URL`     |
| `JOB_EVENTS_QUEUE_URL`                  | none                   | The `job-events` SQS FIFO queue (`terraform output job_queue_urls`). Events use `jobId` as the message group |
| `JOB_STORE`                             | `dynamodb`             | `dynamodb` for the worker; `memory` is available for local runs                                              |
| `VOICE_JOB_HEARTBEAT_SECONDS`           | `30`                   | Heartbeat interval                                                                                           |
| `JOB_EVENT_MIN_INTERVAL_SECONDS`        | `3`                    | Minimum gap between generation events                                                                        |
| `TORCH_NUM_THREADS`                     | CPU limit              | Set to the job's vCPU count                                                                                  |

## Chatterbox version

`chatterbox.json` pins the Chatterbox source by version, commit SHA and archive SHA-256. Multilingual V3 is newer than the last PyPI release (0.1.7), so the pin is a commit of [`resemble-ai/chatterbox`](https://github.com/resemble-ai/chatterbox), whose `pyproject.toml` still says 0.1.7. The cached `fetch-chatterbox` and `build-chatterbox` Nx targets download that commit's source archive from GitHub, reject it if the checksum doesn't match, and build a wheel into `dist/third_party/chatterbox/wheel` for the Dockerfiles to install. Each image build then verifies that the installed Chatterbox module imports successfully before it can be pushed.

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

# Images are built and pushed by deploy-aws.yml, after building the pinned
# Chatterbox wheel.
```

To run it with real weights, put them in a directory with the layout above, mount it at `/models`, and leave `MODEL_BUCKET` unset.
