# Sizing and cost

::: warning Shelved
The Google Cloud deployment is shelved as of 2026-12-06, so this page's Google Cloud sections aren't maintained or tested, and may fall behind AWS: accounts, credits and the Chatterbox model will be AWS-only. AWS is the supported deploy target; see [AWS](/deploy/aws/).
:::

This page covers AWS first, then the shelved Google Cloud deployment. See also [AWS › Sizing and cost](./aws/cost).

## AWS (Lambda + ECS Fargate)

The AWS deployment (#78/#76) is designed to scale to zero when idle.

### API

- **Lambda** behind a Function URL: no requests = no compute bill. You pay per request and GB-second of execution (Node.js runtime on Graviton, arm64, about 20% cheaper per GB-second than x86).
- **Function URL**: no additional charge.
- **Secrets Manager**: 3 secrets (web-session signing key, API keys, Turnstile) at ~$0.40/secret/month.
- **CloudWatch Logs**: ingestion/storage for API and worker log groups (14-day retention by default).
- **EventBridge Scheduler**: 1-minute sweep rule invokes the Lambda; each invocation is a short request.

### Clone workers

- **ECS Fargate** tasks run only while a clone executes (4 vCPU / 16 GiB CPU task, 30 GiB ephemeral). No always-on service.
- **ECR** stores release images.
- **S3**: ~3 GB models bucket plus samples/results with 1-day lifecycle.
- **DynamoDB**: on-demand jobs/web-sessions tables with 24-hour TTL.
- **SQS**: clone-jobs and job-events queues; requests are cheap at low volume.

### Optional GPU clones (#73)

The GPU capacity provider and ASG have a minimum and initial desired capacity
of zero. While no clone is running there is no EC2 instance charge. A running
`g4dn.xlarge` is about `$0.526/hour` on demand (price varies by region); the
`g6.xlarge` and `g5.xlarge` alternatives are more expensive per hour. Model
copy and the ECS managed-scaling idle tail add fixed cost to a cold clone, so
GPU is only selected above the configured CPU estimate threshold or when an
instance is already warm. Spot is not used.

Measured on `g4dn.xlarge`, a cold GPU clone costs about `$0.25` whatever its
length, because the instance boots and then stays up for a billed idle tail of
about 24 minutes. A Fargate CPU clone costs its CPU time. With F5-TTS the two
cost the same at about 1,750 characters, which set the default 4,500-second CPU
threshold. Chatterbox is fast enough on CPU (#158) that no text of up to 5,000
characters reaches that threshold, so a cold GPU is no longer started by default.
See [Performance › AWS GPU estimates](/performance/#aws-gpu-estimates).

### Web app

- **S3** stores a few MB of static files. There is no versioning or lifecycle
  churn; each release overwrites or deletes the previous build.
- **CloudFront** bills per request and per GB transferred. Traffic is tiny for
  a demo, and `PriceClass_100` keeps the edge locations to North America and
  Europe; set `web_price_class` if the audience is elsewhere. Cached hashed
  assets reduce origin reads to near zero.
- **Invalidations** are free for the first 1,000 paths a month; the release
  uses one `/*` invalidation.
- **CloudFront Function** for the SPA fallback is within the free tier at this
  scale.

### Idle cost (expected)

With no traffic and no running clone tasks, expected fixed monthly costs are dominated by Secrets Manager (~$1.20/month for 3 secrets) and small S3/ECR/CloudWatch/DynamoDB storage/request minimums. Lambda, Fargate, Function URL, SQS, and Scheduler incur near-zero cost when unused, and CloudFront and the web bucket are pay-per-use. Verify in AWS Cost Explorer by filtering to tagged `echoforge` resources after deployment. A real idle-cost measurement should be recorded after the first AWS deployment.

## Google Cloud (shelved): Cloud Run

### backend-api

- Scales from zero (`min_instance_count = 0`), up to 3 instances to absorb request or push-retry floods.
- `cpu_idle = true`, so CPU is billed only while a request is being handled.
- Pub/Sub pushes and the Scheduler sweep wake it through OIDC-protected internal routes. Jobs never depend on work the API does in the background.
- Admin metrics are kept in memory, so they reset when it scales to zero and differ between instances.

### Clone job

- 4 vCPU and 16 GiB by default (`voice_inference_cpu`, `voice_inference_memory`).
- `TORCH_NUM_THREADS=4`, so PyTorch doesn't see the host's 6 to 8 cores. One Chatterbox piece at a time.
- A 3-hour task timeout (`voice_job_task_timeout_seconds`) and `max_retries = 0`; a retry would find the Firestore claim already taken.
- Runs as `echoforge-voice-clone-sa`, which can only read models and samples, create sample objects, use Firestore, and publish to `job-events`.
- Copies the models bucket into `/models` at startup. The copied files count against the container's in-memory filesystem, which is why it needs 16 GiB; see [Performance › Model access](/performance/#model-access-copy-or-mount).

### What a clone costs

At Cloud Run job list prices (4 vCPU × $0.000018 + 16 GiB × $0.000002 per second, about $0.37 an hour, before the free tier):

| Clone                        |        Cost |
| ---------------------------- | ----------: |
| Short (about 200 characters) | about $0.05 |
| 900 characters, split in 2   |       $0.22 |
| 2500 characters, split in 4  |       $0.58 |
| 5000 characters, split in 4  |       $1.07 |

The measurements behind these are on [Performance](/performance/).

### Idle cost

There's no always-on service or reserved instance.

The every-minute Scheduler sweep wakes the API, so an instance usually exists, but `cpu_idle = true` throttles its CPU between requests. Only request time is billed, about 1,440 short requests a day, which is effectively free. To check, look for no billable instance time while idle (`billable_instance_time`), not for zero instances.

What's left is storage (the ~3 GB models bucket plus samples kept for a day) and Firestore and Pub/Sub operations.
