# AWS

The Terraform in `infrastructure/aws` deploys EchoForge to AWS. The API runs on an arm64/Graviton Lambda behind CloudFront; CPU clone work runs on Graviton Fargate, with an optional ECS EC2 GPU capacity provider. State and queues use DynamoDB and SQS.

::: info Model licence and watermark
The clone workers run [Chatterbox](https://github.com/resemble-ai/chatterbox) Multilingual V3 (#121). Its code and the `ResembleAI/chatterbox` weights are **MIT** (© 2025 Resemble AI), so commercial use is allowed. Every clone carries Resemble AI's imperceptible Perth watermark, which marks the audio as AI-generated. The pinned sources are in `apps/voice-inference/models.json` and `apps/voice-inference/chatterbox.json`.
:::

## How a clone runs

1. The browser uploads a sample directly to S3 using a presigned POST from the API.
2. `POST /api/voice/clone` writes a job record to DynamoDB and sends `{ jobId }` to the SQS `clone-jobs` queue. The API returns `202` with an estimate.
3. The API Lambda consumes the SQS message, reserves capacity, and launches an ECS clone task (one task per part for split clones). CPU clones run on Fargate; optional GPU-routed clones run on an EC2 GPU capacity provider.
4. The worker claims the job, copies models, generates audio, uploads the WAV to S3, and publishes ordered job events to the SQS FIFO `job-events` queue.
5. The API Lambda consumes job events and applies them to DynamoDB. Clients poll `GET /api/voice/jobs/:id` and download the result from a signed S3 URL.
6. An EventBridge Scheduler rule invokes the API Lambda every minute to sweep stale leases, expired jobs, and lost queue messages.
7. When a job moves to `failed`, by any route, the jobs table's DynamoDB Stream invokes the API Lambda (filtered to that transition only), which stops the job's other ECS tasks and deletes its files. See [When a part fails](/performance/#when-a-part-fails).

## Resources

| Resource | Purpose |
| --- | --- |
| `aws_lambda_function.api` + Function URL | arm64/Graviton backend API HTTP handler; also handles SQS, EventBridge sweep and jobs table stream invocations |
| `aws_lambda_event_source_mapping.job_failures` | Feeds the jobs table's DynamoDB Stream to the API Lambda, filtered to jobs moving to `failed`, for failure cleanup |
| `aws_cloudfront_distribution.web` | Serves the web app from private S3 and forwards `/api/*` to the Function URL with `x-cloudfront-origin-verify` |
| `aws_s3_bucket.web` | Private `dist/apps/web` bucket, readable only through CloudFront OAC |
| `aws_s3_bucket.samples` | Uploaded samples and generated audio, 1-day lifecycle, direct browser uploads via presigned POST |
| `aws_s3_bucket.models` | Model files copied by clone workers at startup |
| `aws_dynamodb_table.voice_jobs` | Clone job records, including split-part state; 24-hour TTL, or 30 days for a logged-in user's clone. The sparse `ownerSub-createdAt-index` serves the [clone history](/api/history). Its stream (`NEW_AND_OLD_IMAGES`) drives failure cleanup |
| `aws_iam_policy.dynamodb_api` | API job-table permissions include `ConditionCheckItem` for account-disable checks and `BatchGetItem` for admin usage reports (#155) |
| `aws_dynamodb_table.web_sessions` | Browser web-session records; TTL-based expiry |
| `aws_sqs_queue.clone_jobs` + DLQ | Standard queue for clone dispatch; retries at capacity and dead-letters after max receives |
| `aws_sqs_queue.job_events` + DLQ | FIFO queue for ordered worker progress events, one message group per job |
| `aws_ecs_cluster.this` | ECS cluster for clone workers |
| `aws_ecs_task_definition.voice_inference_cpu` | Graviton/ARM64 Fargate CPU clone task (4 vCPU / 16 GiB, 30 GiB ephemeral) |
| `gpu.tf` GPU resources | Optional EC2 GPU ASG/capacity provider and GPU task definition when `voice_gpu_enabled = true` |
| `aws_scheduler_schedule.sweep` | One-minute stale-job/lease sweep |
| `aws_secretsmanager_secret.*` | Web-session signing key, API keys, Turnstile secret |
| `aws_ecr_repository.images` | Immutable release images for API, CPU worker and GPU worker |
| `aws_iam_openid_connect_provider.github` + deploy role | GitHub Actions OIDC deploy identity for release tags |
| `aws_budgets_budget.monthly` | Account-wide monthly budget alerts |

## In this section

- [One-time setup](./setup): bootstrap state, OIDC/deploy role, admin apply, quota request, and secrets.
- [Release and deploy](./release): how a release tag reaches AWS.
- [Storage and uploads](./storage): presigned uploads, CORS, and retention.
- [Web sessions](./web-sessions): secrets, Turnstile, and origin verification.
- [Web hosting](./hosting): CloudFront/S3 web app and `/api/*` routing.
- [GPU on ECS](./gpu): optional EC2 GPU clones with CPU fallback.
- [Sizing and cost](./cost): expected idle and per-clone costs.
- [Teardown](./teardown): destroy order and manual cleanup.
