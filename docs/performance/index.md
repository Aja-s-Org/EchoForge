# Performance

Measurements from the Google Cloud deployment, and the limits and defaults derived from them. All runs used the clone job as configured on `main` at the time: 4 vCPU / 16 GiB, `TORCH_NUM_THREADS=4`, one F5-TTS chunk at a time.

## Clone time by text length

Measured on 2026-11-30 (#35) through the deployed API (`request-upload` → `clone` → `jobs/:id`), one clone at a time, with models copied at startup. Every clone used the same 5.3-second mono 24 kHz reference with a `sampleTranscript`, so Whisper didn't run.

|       Text | Chunks | Execution start | Model copy | Load |            Generate |          End to end | Speech out | Peak memory |
| ---------: | -----: | --------------: | ---------: | ---: | ------------------: | ------------------: | ---------: | ----------: |
|  202 chars |      2 |            35 s |       43 s | 44 s |     386 s (6.4 min) |     508 s (8.5 min) |     19.0 s |     5.1 GiB |
| 1013 chars |      8 |            58 s |       44 s | 52 s |     1571 s (26 min) |     1726 s (29 min) |     94.8 s |     5.3 GiB |
| 2511 chars |     18 |            31 s |       45 s | 55 s |     4722 s (79 min) |     4853 s (81 min) |    235.1 s |     5.4 GiB |
| 4883 chars |     34 |           105 s |       45 s | 55 s | 9037 s (2 h 31 min) | 9241 s (2 h 34 min) |    457.1 s |     5.6 GiB |

Upload took under 10 seconds in every run.

::: details How each column was measured

- **Execution start:** from the execution's creation to the worker's Firestore claim.
- **Model copy:** from the claim to the `Synced` log line.
- **Load:** from there to `Model loaded`, including Python imports.
- **Generate:** from `Model loaded` to the `uploading` stage, including a few seconds of reference preparation. The API was polled every 10 seconds, so the upload never showed up as a stage of its own.
- **Peak memory:** the 99th percentile of `run.googleapis.com/container/memory/utilizations` in each execution's window, times 16 GiB. It's lower than the 8.03 GiB below because Whisper isn't loaded when a `sampleTranscript` is given.
- Executions: `echoforge-voice-clone-fp4ps`, `-4v6xh`, `-d89fl` and `-tt4vx`.
  :::

**What the numbers say**

- Generation runs at about 20× real time and grows linearly with the text, at 1.85 to 1.91 seconds per character (1.55 for the 1013-character run). The output is about 0.094 seconds of speech per character.
- The fixed cost per clone (start, copy, load) was 122 to 204 seconds. Execution start varies the most, from 31 to 105 seconds.
- A clone of about 5000 characters takes about 2 h 34 min. That fits under the 3-hour task timeout, but with only about 12% margin to the worker's deadline.

**Limits derived from them**

- The API's time model is `VOICE_CLONE_STARTUP_SECONDS = 210` plus `VOICE_CLONE_SECONDS_PER_CHAR = 1.9`, plus `VOICE_CLONE_TRANSCRIBE_SECONDS = 40` without a `sampleTranscript`. These are the top of the measured ranges, and `estimatedTime` in the `202` response comes from them.
- The worker stops itself at `VOICE_JOB_DEADLINE_SECONDS` = 10800 − 300 = 10500 seconds, and publishes `failed` with a `TimeoutError:` message.
- The API rejects (`400`) any text whose estimate is over 90% of that deadline: **about 4860 characters with a `sampleTranscript`, 4840 without**. So the 5000-character maximum doesn't fit in one task; longer texts are split.

## Long clones are split

Since #52, a long text is split into parts that run in parallel, as tasks of one Cloud Run job execution. The wait drops to about one part's time, and the full 5000 characters fit under the task timeout.

1. The API estimates the clone with the single-task model above. If the estimate is over `VOICE_SPLIT_THRESHOLD_SECONDS` (1800 seconds, about 840 characters), or the text is over the single-task limit, it splits the text at sentence ends. It uses enough parts to keep each near `VOICE_SPLIT_TARGET_SECONDS` (1200 seconds of generation), up to `VOICE_SPLIT_MAX_PARTS` (4).
2. The dispatcher starts one execution with one task per part. A split clone holds one slot per task, so `voice_job_max_concurrent` (4) caps CPU tasks, not clones. A clone wider than the free slots waits, unless nothing else is running.
3. Each task reads `CLOUD_RUN_TASK_INDEX`, claims its part in Firestore (`partClaims`), clones it, uploads `voice_results/<job>-part<i>.wav`, publishes `partCompleted`, and records the file in `partOutputs`.
4. The task that records the last part is elected once (`assembledBy`). It joins the parts with the same 0.15-second crossfade F5-TTS uses between its own batches, uploads the result and publishes `completed`. The other tasks exit without a final event.
5. A failed part fails the whole job. `max_retries` stays 0, and each part is claimed only once.

While it runs, every event carries `part` (and `seq` counts per part), the API keeps each part's progress in `parts.<i>`, and the job's `progress` is `{stage, current: finished parts, total: parts}`. `GET /voice/jobs/:id` returns `parts` with each part's stage and chunk counts. The status is `uploading` only once every part is done and the result is being joined.

**What it costs:** generation time is the same, but each extra part pays the start-up again (about 210 seconds). Each part's estimate allows for parts up to 15% longer than average, because parts end at sentence boundaries.

|       Text | Parts | Estimated wait |           One task | CPU time | Cost at $0.37/h |
| ---------: | ----: | -------------: | -----------------: | -------: | --------------: |
|  900 chars |     2 |         20 min |             32 min |   36 min |           $0.22 |
| 2500 chars |     4 |         27 min |             83 min |   94 min |           $0.58 |
| 5000 chars |     4 |         50 min | rejected (162 min) |  173 min |           $1.07 |

Set `voice_split_max_parts = 1` to turn splitting off; the single-task limit then applies again.

## AWS GPU estimates

These are **planning estimates, not measurements from an AWS deployment**. The
F5-TTS generation-rate estimate comes from published F5-TTS results and the
measured 0.094 seconds of speech output per input character. AWS per-instance
prices are on-demand list prices in `us-east-1`; they vary by region and date.

| Worker        | GPU         | On-demand $/hour | Estimated generation seconds/char | Estimated generation cost/1,000 chars |
| ------------- | ----------- | ---------------: | --------------------------------: | ------------------------------------: |
| `g4dn.xlarge` | T4, 16 GB   |           $0.526 |                            ~0.045 |                              ~$0.0066 |
| `g6.xlarge`   | L4, 24 GB   |           $0.805 |                            ~0.030 |                              ~$0.0067 |
| `g5.xlarge`   | A10G, 24 GB |           $1.006 |                            ~0.030 |                              ~$0.0084 |

Fargate CPU at 4 vCPU / 16 GiB is about `$0.233/hour` and `$0.123` per 1,000
generation characters using the measured CPU rate. GPU generation is much
cheaper, but the GPU task also incurs instance startup, model-copy, and ECS
scale-in idle-tail time. The initial AWS routing threshold is 2,900 CPU-estimate
seconds (roughly 1,400 characters) to account for those fixed costs; it is
configurable and should be retuned after benchmarking. An already-warm GPU
with a free slot is preferred regardless of text length.

The default AWS values (`voice_gpu_startup_seconds = 300`,
`voice_gpu_seconds_per_char = 0.045`) are provisional. The AWS performance
measurements remain **not run**: they require deploying the GPU capacity
provider and obtaining G/VT quota. Run the same 202 / 1013 / 2511 / 4883
character texts on `g4dn.xlarge` and `g6.xlarge`, and compare against Fargate
x86/ARM. Record cold and warm startup, model copy/load, generation time,
peak GPU memory, idle scale-in tail, and full cost per clone before treating
these estimates or the threshold as final.

## Model access: copy or mount

The clone job copies the ~3 GB of model files from Cloud Storage at startup (`MODEL_BUCKET`). The alternative, mounting the bucket read-only with GCS FUSE, was much slower (#43).

#41 measured both locally first, in the built image (4 vCPU, one clone with Whisper transcription), in seconds:

| Model access           | Stage | Load | Transcribe | Generate | Peak memory |
| ---------------------- | ----: | ---: | ---------: | -------: | ----------: |
| Copy at startup        |  24.4 |  6.6 |       18.6 |     68.4 |    6.54 GiB |
| Mounted read-only tree |     0 | 10.7 |       21.7 |     68.1 |    6.54 GiB |

That mount was a local bind mount, not GCS FUSE, so it left out Cloud Storage latency. #43 ran the same clone on the deployed 4 vCPU / 16 GiB job:

| Model access (Google Cloud) | Stage |                                                  Load |                               Transcribe |    Generate | Peak memory |
| --------------------------- | ----: | ----------------------------------------------------: | ---------------------------------------: | ----------: | ----------: |
| Copy at startup             |  25 s | 3.5 s F5-TTS (~51 s from sync to ready, with imports) |          12 s (incl. 0.5 s Whisper load) |       188 s |    8.03 GiB |
| GCS FUSE, default mount     |     0 |                                       6 m 49 s F5-TTS | over 8 m 51 s loading Whisper, cancelled | not reached |    4.92 GiB |
| GCS FUSE, tuned mount       |     0 |                                       7 m 15 s F5-TTS | 12 m 51 s (incl. 12 m 33 s Whisper load) |       232 s |    5.39 GiB |

::: details Method
Stage and load come from worker logs; transcribe and generate from the API's stage transitions. Peak memory is the highest `run.googleapis.com/container/memory/usage` mean in each execution's window. Whisper loads lazily inside the transcribe stage, so its load time shows under Transcribe. The tuned mount used `only-dir=models/v1`, `sequential-read-size-mb=200` and `client-protocol=grpc`. Executions: `echoforge-voice-clone-kzd7d` (copy), `-m9vqk` (default, cancelled) and `-c5qt6` (tuned).
:::

Copying costs about 25 seconds once and then loads in seconds, whereas FUSE makes every read a Cloud Storage request. So the job keeps `MODEL_BUCKET`, and keeps 16 GiB: the copied files count against the container's in-memory filesystem, the copy run peaked at 8.03 GiB, and in #36 the job was killed at 8 GiB as soon as Whisper loaded.
