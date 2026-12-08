# Performance

This page describes the **current Chatterbox worker on AWS**. CPU estimates use the Chatterbox measurements from AWS Graviton Fargate (#158); the GPU estimate is an older configuration value, not a Chatterbox GPU benchmark. For the API's credit reservation estimate, see [Credits](/api/credits#estimate).

The optional [clone sample cleanup](/performance/sample-cleanup) reuses the standalone denoiser; its speaker-quality evaluation is pending a consented test set.

## Chatterbox CPU on AWS Graviton Fargate {#aws-fargate-cpu-with-chatterbox}

Measured on 2026-12-07 (#158) on the deployed worker image (`v0.1.0-alpha.36`), in a one-off 4 vCPU / 16 GiB Graviton Fargate task. Chatterbox loaded once and cloned three English texts in sequence, using the default `exaggeration` and `cfg_weight` (0.5) and a 30-second reference clip.

| Text       | Chunks | Generate | Per character | Speech out | Slowest chunk |
| ---------: | -----: | -------: | ------------: | ---------: | ------------: |
| 178 chars  |      1 |     72 s |        0.40 s |      8.3 s |          58 s |
| 1981 chars |     10 |    674 s |        0.34 s |    105.5 s |          89 s |
| 4430 chars |     23 |   1528 s |       0.345 s |    231.6 s |          84 s |

::: details How it was measured

- **Generate** is the worker's `ChatterboxEngine.clone` call, including about 14 seconds to prepare the reference clip once per clone.
- **Slowest chunk** is the longest gap between progress callbacks. Chunks were up to about 200 characters and took 37 to 89 seconds to generate.
- Copying models from S3 and loading Chatterbox took 31 seconds after the container started.
- The first API clone (job `935f9c18`, about 740 characters split in two) took 82 seconds from creation until both tasks had loaded the model, and 227 seconds to complete.
  :::

Chatterbox generated at **0.34–0.40 seconds of compute per text character** in these runs. The measured output audio was about **0.05 seconds per Latin character**. The API's current credit reservation uses a conservative 0.094-second estimate, but the final charge is settled from the generated WAV's actual duration.

## Current time estimates and split routing {#long-clones-are-split}

The CPU estimate is `ceil(110 + 0.45 × characters)` seconds: `voice_clone_startup_seconds = 110` and `voice_clone_seconds_per_char = 0.45`. These are the current Chatterbox-on-Graviton settings. `estimatedTime` excludes time spent waiting in a queue.

- The API splits a script when its one-task CPU estimate exceeds `VOICE_SPLIT_THRESHOLD_SECONDS` (1800 seconds), or when it exceeds the one-task deadline. With the current estimate, the split threshold is about **3,756 characters**.
- Parts end at sentence boundaries, target `VOICE_SPLIT_TARGET_SECONDS` (1200 seconds of generation), and run in parallel, up to `VOICE_SPLIT_MAX_PARTS` (4). A 5,000-character script uses two parts and is estimated at about 24 minutes.
- Each part pays its own task start-up. The final task joins the WAVs and publishes completion.
- Clone-finished emails default to estimates over 300 seconds, about **423 Latin characters** at the current CPU estimate. They go only to a signed-in owner with a verified address and are claimed at most once; see [Accounts › Clone-finished emails](/api/accounts#clone-finished-emails).

## GPU routing {#aws-gpu-estimates}

GPU workers are **off by default**. When enabled, `voice_gpu_threshold_seconds` is 4500 seconds, but even the largest valid script (5,000 characters) has a CPU estimate of about 2,360 seconds. Therefore, under the current model, a valid script is sent to GPU only when an instance is already warm and has a free slot; otherwise it runs on CPU. The GPU startup and per-character estimates are inherited from an earlier benchmark and have not been remeasured with Chatterbox. Keep GPU off unless its cold-start timeout has been measured; see [AWS GPU on ECS](/deploy/aws/gpu).

## Progress and failure cleanup

The web app shows one progress bar per clone, including split clones. It estimates the time left from the current CPU model and progress, and does not expose parts or chunk details. Failed clones show a friendly message, offer no download, and refund their credit reservation.

On AWS, each running part writes a heartbeat every 30 seconds. The API checks each part's heartbeat and dispatch lease in the minute-by-minute sweep. A failed event or a stale, unclaimed part fails the whole job; the DynamoDB Stream invokes the API Lambda to stop the other ECS tasks and delete the job's S3 result and part files. The bucket's one-day lifecycle is the backstop.

| Failure | Detection | Typical time to fail |
| ------- | --------- | -------------------: |
| A part raises an error | Its `failed` event reaches the API | Seconds; siblings stop at their next status check |
| A part stops heartbeating | The part heartbeat is over 75 seconds old | About 2 minutes, including the sweep interval |
| A part never claims | Its dispatch lease expires (10 minutes) | About 11 minutes |
| Every task dies | The job heartbeat is over 3 minutes old | About 4 minutes |
| A clone hangs | It passes estimate × 2 + 10 minutes, capped at 3 hours | At the hard limit |

### What users see {#what-users-see}

`GET /voice/jobs/:id` reports progress from 0 to 100. Starting occupies the first 10 points, generation advances toward 90 across the chunks of every part, and saving is 90; completion is 100. While a clone runs, the web app shows “about N min left” and never leaves the countdown at zero. API-key callers can also inspect per-part progress and the worker's raw error.

### When a part fails {#when-a-part-fails}

A part failure, stale heartbeat, missing claim or hard-limit timeout fails the whole job. The DynamoDB Stream's filter only invokes cleanup when a job moves into `failed`. The API stops the other ECS tasks and deletes `voice_results/<job>-*`; cleanup is idempotent and can retry task-stop or store failures. The S3 lifecycle rule removes any object that could not be deleted immediately.

## Model startup on Fargate

The worker copies the roughly 3 GB of pinned model files from S3 to the task's 30 GiB ephemeral disk at start-up. Mountpoint for S3 cannot be used on Fargate because it requires `/dev/fuse` and `SYS_ADMIN`; use the [AWS cost guide](/deploy/aws/cost#model-startup-tradeoff) for the current copy-versus-mount tradeoff.
