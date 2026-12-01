# Sizing and cost

## backend-api

- Scales from zero (`min_instance_count = 0`), up to 3 instances to absorb request or push-retry floods.
- `cpu_idle = true`, so CPU is billed only while a request is being handled.
- Pub/Sub pushes and the Scheduler sweep wake it through OIDC-protected internal routes. Jobs never depend on work the API does in the background.
- Admin metrics are kept in memory, so they reset when it scales to zero and differ between instances.

## Clone job

- 4 vCPU and 16 GiB by default (`voice_inference_cpu`, `voice_inference_memory`).
- `TORCH_NUM_THREADS=4`, so PyTorch doesn't see the host's 6 to 8 cores. One F5-TTS chunk at a time.
- A 3-hour task timeout (`voice_job_task_timeout_seconds`) and `max_retries = 0`; a retry would find the Firestore claim already taken.
- Runs as `echoforge-voice-clone-sa`, which can only read models and samples, create sample objects, use Firestore, and publish to `job-events`.
- Copies the models bucket into `/models` at startup. The copied files count against the container's in-memory filesystem, which is why it needs 16 GiB; see [Performance › Model access](/performance/#model-access-copy-or-mount).

## What a clone costs

At Cloud Run job list prices (4 vCPU × $0.000018 + 16 GiB × $0.000002 per second, about $0.37 an hour, before the free tier):

| Clone | Cost |
|---|---:|
| Short (about 200 characters) | about $0.05 |
| 900 characters, split in 2 | $0.22 |
| 2500 characters, split in 4 | $0.58 |
| 5000 characters, split in 4 | $1.07 |

The measurements behind these are on [Performance](/performance/).

## Idle cost

There's no always-on service or reserved instance.

The every-minute Scheduler sweep wakes the API, so an instance usually exists, but `cpu_idle = true` throttles its CPU between requests. Only request time is billed, about 1,440 short requests a day, which is effectively free. To check, look for no billable instance time while idle (`billable_instance_time`), not for zero instances.

What's left is storage (the ~3 GB models bucket plus samples kept for a day) and Firestore and Pub/Sub operations.
