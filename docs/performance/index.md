# Performance

Measurements from the Google Cloud and AWS deployments, and the limits and defaults derived from them. All CPU runs used the clone task as configured on `main` at the time: 4 vCPU / 16 GiB, `TORCH_NUM_THREADS=4`, one F5-TTS chunk at a time.

::: info Measured with F5-TTS, except one section
Every figure on this page except [AWS Fargate CPU with Chatterbox](#aws-fargate-cpu-with-chatterbox) was measured with F5-TTS, before the switch to Chatterbox (#121). The first Chatterbox clones ran about five times faster on CPU than the F5 time model said, so the AWS CPU rate was measured again (#158). The GPU settings (`voice_gpu_seconds_per_char`, `voice_gpu_startup_seconds`) and the split settings are still F5's. Chatterbox's memory has not been measured: its weights are about 3.2 GB in fp32 and the estimate is 4 to 7 GB at run time, inside the 16 GiB CPU task and the 16 GB T4.
:::

The Google Cloud deployment is now [shelved](/deploy/gcp). Its numbers below are kept as a record and are still the code defaults; AWS Terraform sets its own CPU time model from the [AWS Fargate benchmark](#aws-fargate-cpu-x86-or-graviton).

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
5. A failed part fails the whole job at once (see [When a part fails](#when-a-part-fails)). `max_retries` stays 0, and each part is claimed only once.

While it runs, every event carries `part` (and `seq` counts per part), and the API keeps each part's stage and chunk counts in `parts.<i>`. The status is `uploading` only once every part is done and the result is being joined.

### What users see

Since #132 the web app shows one bar per clone, whether it was split or not. `GET /voice/jobs/:id` returns `progress` from 0 to 100, which the API works out from every part:

| Stage      | Status                                                  | `progress`                                            |
| ---------- | ------------------------------------------------------- | ----------------------------------------------------- |
| Queued     | `queued`                                                | 0                                                     |
| Starting   | `dispatched`, `running`, `provisioning`, `transcribing` | 2 to 7                                                |
| Generating | `generating`                                            | 10 + 80 × chunks done ÷ total chunks across all parts |
| Saving     | `uploading`                                             | 90                                                    |
| Ready      | `completed`                                             | 100                                                   |
| Failed     | `failed`                                                | absent                                                |

A part that hasn't reported its chunk count yet is counted from its text length and the chunks per character of the parts that have, so the bar doesn't jump when a slow part starts. The web app shows "about N min left": the countdown from the estimate while the clone keeps up, and the share of the estimate still to do once it runs late, so it never sits at zero. It never mentions parts, chunks or joining. A failed clone shows "Something went wrong generating your audio. Please try again." (or a shorter-script hint for a timeout), refunds its credits and offers no download.

API-key (service and admin) callers also get `parts` with each part's stage and chunk counts, `progressDetail` with the job's raw stage progress, and the worker's raw `error`, for debugging.

### When a part fails

A clone never sits "in progress" after it broke (#132). Whatever fails it, the job record moves to `failed`, and that transition triggers cleanup: the API stops every ECS task the job still has (`StopTask` on the task ARNs in `metadata.ecsLaunch`) and deletes its files, each `voice_results/<job>-part<i>.wav` and anything else under `voice_results/<job>-`, such as a partial joined result. The 1-day S3 lifecycle rule stays as the backstop.

**Cleanup is event driven.** On AWS the jobs table has a DynamoDB Stream, and a filtered event source mapping invokes the API Lambda only for records whose new image has `status = failed` and whose old image did not. Every route to `failed` writes the table, so every route triggers cleanup exactly once, plus harmless retries:

```text
event handler (part published `failed`) ─┐
sweep (stale part, unclaimed part, limit) ┼─► jobs table: status → failed ─► stream ─► API Lambda
worker fallback (couldn't publish)       ─┘                                             │
                                                         stop the job's ECS tasks ◄──────┤
                                                 delete voice_results/<job>-* ◄──────────┤
                                     free a slot the worker's own write left ◄───────────┘
```

- The API's own failure writes free the slot and refund the credits in the same transaction. A worker's fallback write can't, so the stream handler frees a leftover slot; the every-minute sweep settles its credits.
- The handler re-reads the job, and skips one that is no longer `failed`. Every step is idempotent, so a redelivered record is harmless. Errors are logged; a record is reported for a retry (up to 3, for at most an hour, with the batch bisected) only when the job couldn't be read, a task couldn't be stopped or the slot couldn't be freed. A file that can't be deleted isn't worth a retry: the lifecycle rule removes it.
- Locally, in tests and on the shelved Google Cloud path there is no stream (`JOB_FAILURE_CLEANUP` is unset, so `inline`): the event handler and the sweep run the same cleanup straight after their own write. Locally every route to `failed` is one of the API's own writes, because the local launcher sends its events through the API. Lambda sets `JOB_FAILURE_CLEANUP=stream`, so those paths do nothing more there.
- **Late uploads.** A worker reads the job right before each upload (its part file, the joined result, or a single task's result) and skips it for a failed job. It reads the job again right after the upload, and deletes what it just wrote if the job failed meanwhile. Cleanup lists the job's files only after the job is marked failed, so either the object existed when cleanup listed (and cleanup deletes it), or the failure was already written when the worker re-read (and the worker deletes it). An object survives only if that re-read or the delete itself fails; the lifecycle rule removes it within a day.

| What happens                                         | Who notices                                                                                             | Shows **Failed** within              |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| A part raises an error                               | The part publishes `failed`; the event handler fails the job                                            | seconds; siblings stop within ~1 min |
| A part's task dies silently (OOM, Spot or host loss) | The sweep: that part's `partHeartbeats.<i>` is over 75 s old                                            | about 2 min                          |
| A part never claims its slot                         | The sweep: no `partClaims.<i>` by the later of the dispatch lease and 75 s after the first part's claim | the lease (10 min after dispatch)    |
| Every task dies                                      | The sweep: the job's `heartbeatAt` is over 3 min old                                                    | about 4 min                          |
| The clone hangs                                      | The sweep: running past estimate × 2 + 10 min                                                           | that limit, at most 3 h              |

- **Per-part heartbeats.** Each part's worker writes `partHeartbeats.<i>` when it claims its part, then (with the job's `heartbeatAt`) every `VOICE_JOB_HEARTBEAT_SECONDS` (30). The every-minute sweep lists running jobs from the DynamoDB `status-index` (at most `VOICE_JOB_SWEEP_ACTIVE_LIMIT`, 500, with a warning past that) and fails one if any unfinished part (no `partOutputs.<i>` yet) is stale, measured from its claim if it never beat. Because the claim writes the first heartbeat, every split job a current worker claimed is judged per part from its first claim; only a job no current worker ever claimed (no `partHeartbeats` at all, such as one in flight during a deploy) falls back to the job heartbeat. A beat that loses every write race with its sibling parts logs a warning.
- **Late claims.** A part must claim by the end of the dispatch lease, or within one part heartbeat timeout of the first part's claim if that is later, so a part starting seconds after a sibling that itself claimed late doesn't fail the job.
- **Running parts stop themselves.** Each heartbeat returns the job, and between chunks the worker reads the job's status again (DynamoDB `GetItem`, at most every 10 seconds, `VOICE_JOB_STATUS_CHECK_SECONDS`). Once the job is `failed`, the part stops at the next chunk boundary, drops the chunks it hasn't started, uploads nothing and publishes nothing. So a missed `StopTask` still ends quickly. This check is the backstop to the stream.
- **A failed job stays failed.** The worker's fallback terminal write (used only when it can't publish the event) is conditional on the job not being `completed` or `failed` already, so it can never flip one into the other.
- **Hard upper limit.** Any running clone, split or not, CPU or GPU, still unfinished at `startedAt` + estimate × 2 + `VOICE_JOB_HARD_LIMIT_MARGIN_SECONDS` (600) fails. The limit is capped by `VOICE_JOB_MAX_RUNTIME_SECONDS`, else the worker deadline, else 3 hours, because ECS tasks have no timeout of their own.
- **The GPU path** follows the same rules once a GPU task has claimed its job; before that, the [CPU fallback](/deploy/gpu) applies.

The API's tuning variables are `VOICE_JOB_PART_HEARTBEAT_TIMEOUT_MS` (2.5 × `VOICE_JOB_HEARTBEAT_SECONDS`, so 75000), `VOICE_JOB_HEARTBEAT_TIMEOUT_MS` (180000), `VOICE_JOB_HARD_LIMIT_MARGIN_SECONDS`, `VOICE_JOB_MAX_RUNTIME_SECONDS` and `VOICE_JOB_SWEEP_ACTIVE_LIMIT`. The infrastructure for this is the jobs table stream, its event source mapping on the API Lambda and the stream read permissions (see [AWS deploy](/deploy/aws/)), plus `s3:DeleteObject` on `voice_results/*` for the worker, so it can remove its own late uploads. The stream is free, and the filter means the Lambda runs only once per failed clone.

**What it costs:** generation time is the same, but each extra part pays the start-up again (about 210 seconds). Each part's estimate allows for parts up to 15% longer than average, because parts end at sentence boundaries.

|       Text | Parts | Estimated wait |           One task | CPU time | Cost at $0.37/h |
| ---------: | ----: | -------------: | -----------------: | -------: | --------------: |
|  900 chars |     2 |         20 min |             32 min |   36 min |           $0.22 |
| 2500 chars |     4 |         27 min |             83 min |   94 min |           $0.58 |
| 5000 chars |     4 |         50 min | rejected (162 min) |  173 min |           $1.07 |

Set `voice_split_max_parts = 1` to turn splitting off; the single-task limit then applies again.

## AWS Fargate CPU: x86 or Graviton

Measured on 2026-12-06 (#112) through the deployed AWS API in `us-west-2`, one clone at a time, on the 4 vCPU / 16 GiB Fargate task, first on x86 and then on Graviton (ARM64). The texts and reference clip are the same as in [Clone time by text length](#clone-time-by-text-length), with a `sampleTranscript`. The API used the Google Cloud time model, so 1013 characters ran as 2 parts and 1700 characters as 3.

| Text | Parts | Arch     | Running | Generating |   Done | End to end |
| ---: | ----: | -------- | ------: | ---------: | -----: | ---------: |
|  202 |     1 | x86      |    75 s |       99 s |  576 s |      585 s |
|  202 |     1 | Graviton |    68 s |       83 s |  613 s |      622 s |
| 1013 |     2 | x86      |    72 s |      102 s | 1434 s |     1449 s |
| 1013 |     2 | Graviton |    59 s |       74 s | 1635 s |     1646 s |
| 1700 |     3 | x86      |    65 s |       84 s | 1418 s |     1430 s |
| 1700 |     3 | Graviton |    59 s |       73 s | 1664 s |     1685 s |

::: details How each column was measured

- Each column is seconds from the job's dispatch to ECS: **Running** is the first task's claim, **Generating** its first chunk, **Done** the last part finishing generation, and **End to end** the `completed` event, after the parts are joined and uploaded.
- For split clones the timings are the slowest part's.
- Jobs: `caa80aab`, `5cd6c516`, `67adba84` (x86); `2682ae26`, `eba9d7c0`, `55311dcd` (Graviton).
  :::

**What the numbers say**

- Graviton starts generating about 10 to 30 seconds sooner, but generates **11 to 19% slower**: 11% for 202 characters, 17 to 19% for the split clones.
- Graviton costs 20% less per hour (`$0.186` against `$0.233` for 4 vCPU / 16 GiB in `us-west-2`), so a clone costs less overall: about **15% less** for 202 characters and **6% less** for the 3-part clone (about `$0.26` against `$0.28`).
- Fitted to these runs, x86 needs about 160 seconds plus 2.1 seconds per character, and Graviton about **110 seconds plus 2.5 seconds per character**.

**Settings derived from them**

- The CPU task runs on Graviton: `voice_cpu_architecture = "ARM64"` (the default). `X86_64` generates 11 to 19% faster for about 6 to 15% more per clone. The release workflow builds the voice-inference image for both.
- `voice_clone_startup_seconds = 110` and `voice_clone_seconds_per_char = 2.5` set `VOICE_CLONE_STARTUP_SECONDS` and `VOICE_CLONE_SECONDS_PER_CHAR` on AWS. For 202 characters the model gives 615 seconds against 613 measured; for the split runs, with the parts they ran as, it gives 1601 and 1777 seconds against 1635 and 1664 measured (the **Done** column).
- The split settings stay at 1800, 1200 and 4 parts. With the Graviton model a clone is split from about 680 characters, and anything over 1440 characters uses 4 parts.

These rates were replaced for Chatterbox; see the next section.

## AWS Fargate CPU with Chatterbox

Measured on 2026-12-07 (#158) on the deployed worker image (v0.1.0-alpha.36), as a one-off Graviton Fargate task (4 vCPU / 16 GiB, the same task definition clones use). It skipped the API: the task loaded Chatterbox once, then cloned three English texts one after another, with the default `exaggeration` and `cfg_weight` (0.5) and a 30-second reference clip.

|       Text | Chunks | Generate | Per character | Speech out | Slowest chunk |
| ---------: | -----: | -------: | ------------: | ---------: | ------------: |
|  178 chars |      1 |     72 s |        0.40 s |      8.3 s |          58 s |
| 1981 chars |     10 |    674 s |        0.34 s |    105.5 s |          89 s |
| 4430 chars |     23 |   1528 s |       0.345 s |    231.6 s |          84 s |

::: details How each column was measured

- **Generate:** the worker's `ChatterboxEngine.clone` call, including about 14 seconds to prepare the reference clip once per clone (the gap between the 178-character clone and its only chunk).
- **Slowest chunk:** the longest gap between two progress callbacks. Chunks are up to about 200 characters, and took 37 to 89 seconds.
- Copying the models from S3 and loading Chatterbox took 31 seconds after the container started.
- The first Chatterbox clone through the API (job `935f9c18`, about 740 characters in 2 parts) took 82 seconds from creation until both parts had loaded the model, and 227 seconds to `completed`.
  :::

**What the numbers say**

- Chatterbox generates at about **0.35 seconds per character** on Graviton, about seven times faster than F5-TTS's 2.5. Single chunks ran at up to about 0.45.
- Speech out is about 0.05 seconds per character, against F5's 0.094, so a clone of the same text is shorter. Credits are still estimated at 0.094 before the clone and charged from the real length.

**Settings derived from them**

- `voice_clone_seconds_per_char = 0.45`, the slowest chunk's rate, as the F5 figures used the top of their range. `voice_clone_startup_seconds` stays at 110: task start, model copy and load (82 seconds measured through the API), plus the reference preparation.
- With these, a clone is split from about 3,750 characters, and up to 5,000 characters always runs as 2 parts. A 5,000-character clone is estimated at about 24 minutes.
- No text of up to 5,000 characters reaches `voice_gpu_threshold_seconds` (4,500 s) any more: the largest single-task CPU estimate is about 2,360 seconds. That matches the cost: 5,000 characters in 2 CPU parts cost about `$0.13`, against about `$0.25` for a cold GPU clone. So the GPU is only used when an instance is already warm. Lower the threshold to trade money for wait time.
- The stuck-job hard limit is twice the estimate plus 10 minutes, so it keeps more than double the measured time even for the slowest chunks.
- Clone-finished emails go to clones estimated over `notify_min_seconds` (300 s), which is now about 420 characters and up, against about 80 with F5's rate.

## AWS GPU estimates

Measured on 2026-12-04 (#73) through the deployed AWS API (`request-upload` → `clone` → `jobs/:id`) in `us-west-2`, one clone at a time, on one `g4dn.xlarge` (T4, 16 GB). For the run, Terraform sent every clone to the GPU (`voice_gpu_threshold_seconds = 1`) and capped the group at one instance. The texts and reference clip are the same as in [Clone time by text length](#clone-time-by-text-length), with a `sampleTranscript`, so Whisper didn't run.

|       Text | Instance | Submit to claim | Generate and upload | End to end |
| ---------: | -------- | --------------: | ------------------: | ---------: |
|  202 chars | cold     | 332 s (5.5 min) |                37 s |      369 s |
| 2511 chars | cold     | 279 s (4.7 min) |               110 s |      389 s |
|  202 chars | warm     |             4 s |                44 s |       48 s |
| 1013 chars | warm     |             3 s |                71 s |       75 s |
| 4883 chars | warm     |             3 s |               194 s |      197 s |

::: details How each column was measured

- **Submit to claim:** from the job's `createdAt` to its `startedAt`, when the worker claimed it. On a cold start this covers ECS asking for an instance (85 and 140 s after submit), the instance booting and joining the cluster, the image pull and the task start (192 and 194 s from instance launch to claim).
- **Generate and upload:** from `startedAt` to `completedAt`. It includes the task loading the model, which a warm instance still does for every clone, because each clone is its own task.
- **Idle tail:** from the last clone's `completedAt` to the Auto Scaling group's scale-in activity, and to the instance's termination.
- Jobs: `4f188076`, `3bc93d2a` (cold); `81359666`, `f8670a2a`, `107c8486` (warm).
  :::

**What the numbers say**

- Generation on the T4 is about **37 seconds plus 0.032 seconds per character**. The 37 seconds is mostly the task loading the model. A 5000-character clone takes about 3.3 minutes, against about 2.5 hours in one CPU task.
- A **cold start adds 4.5 to 5.5 minutes** before the clone starts. Most of the spread is how long ECS managed scaling takes to ask for an instance.
- After the last clone, ECS scales the group in after about **16 to 17 minutes**, and the instance is terminated about **24 minutes** after the clone finished. The whole tail is billed.

**Settings derived from them**

- `voice_gpu_startup_seconds = 370` and `voice_gpu_seconds_per_char = 0.035`: the slowest cold start plus the model load, and the measured rate with a little room. A clone sent to an already warm instance is estimated without the start-up, so its estimate is about 40 seconds short.
- `voice_gpu_scaleup_timeout_seconds = 600`: the slowest cold start was 332 seconds, so a GPU task that hasn't claimed its job after 10 minutes is treated as stuck and the job goes to CPU.

**Cost and break-even**

A cold clone keeps the instance running for its boot (about 194 s), the clone, and the 24-minute tail, so it costs about **$0.25 at $0.526/hour** whatever its length. On Graviton Fargate (4 vCPU / 16 GiB, about `$0.186/hour`) a clone costs its CPU time, including the start-up of every part of a split clone. The CPU columns use the F5-TTS [Graviton time model](#aws-fargate-cpu-x86-or-graviton) and the split settings. With [Chatterbox's rate](#aws-fargate-cpu-with-chatterbox) CPU is cheaper than a cold GPU at every length up to 5,000 characters, so the table and the break-even below are a record of F5-TTS.

|       Text | Parts | Fargate CPU | Wait on CPU | GPU, cold instance | Wait on cold GPU |
| ---------: | ----: | ----------: | ----------: | -----------------: | ---------------: |
| 1000 chars |     3 |       $0.15 |     ~18 min |              $0.25 |           ~7 min |
| 1750 chars |     4 |       $0.25 |     ~23 min |              $0.26 |           ~7 min |
| 2500 chars |     4 |       $0.35 |     ~32 min |              $0.26 |           ~7 min |
| 5000 chars |     4 |       $0.72 |     ~62 min |              $0.27 |           ~9 min |

With F5-TTS the two cost the same at about 1750 characters, a single-task CPU estimate of about 4,500 seconds (110 + 2.5 × 1750), so `voice_gpu_threshold_seconds` defaults to **4500**. The measured 3-part Graviton clone of 1700 characters cost about `$0.26`, a little more than the model gives, so the real break-even may be slightly lower. Below it, CPU is cheaper but much slower; lower the threshold to trade money for wait time. A clone sent to an instance that is already warm only pays for its own run, a few cents, which is why a warm instance with a free GPU is used whatever the length.

Not measured yet: `g6.xlarge` and `g5.xlarge`, which are only used if `g4dn.xlarge` can't be launched; peak GPU memory; Whisper transcription on the GPU; and peak memory of the Fargate CPU task.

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

### AWS Fargate (#104)

The Fargate task copies the models from S3 to its 30 GiB ephemeral disk at startup. In the [Fargate runs](#aws-fargate-cpu-x86-or-graviton) the copy took about **10 seconds** and loading the model about 11 more; dispatch to model loaded was about 90 to 100 seconds, most of it Fargate starting the task and pulling the image.

Mounting the bucket with Mountpoint for S3 isn't an option on Fargate: Mountpoint is a FUSE file system, which needs `/dev/fuse` and the `SYS_ADMIN` capability, and Fargate supports neither. The copy costs about 10 seconds per task, and the disk space is in the task price up to 20 GiB (the task pays for 10 GiB more), so the task keeps copying. This wasn't tested on Fargate; it follows from the Fargate task definition limits.
