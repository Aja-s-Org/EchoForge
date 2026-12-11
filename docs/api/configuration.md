# Configuration

The API reads plain environment variables. It uses no cloud-specific secret SDK: on AWS, Lambda/ECS can inject the secrets from Secrets Manager or environment configuration. Terraform sets these for deployments; see [Deploy](/deploy/) and [AWS](/deploy/aws/).

## Storage and samples

| Variable                   | Default             | Notes                                                                                                               |
| -------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `CLOUD_PROVIDER`           | `aws`               | `aws`, or `local` for a deployment without cloud services                                                                 |
| `ECHOFORGE_SAMPLES_BUCKET` | `echoforge-samples` | Bucket for samples and results                                                                                      |
| `AWS_REGION`               | `us-east-1`         | AWS only                                                                                                            |
| `VOICE_SAMPLE_MAX_BYTES`   | `52428800` (50 MiB) | One limit for the signed upload range, the `/voice/clone` check and the worker. Terraform: `voice_sample_max_bytes` |
| `PORT`                     | `3000`              |                                                                                                                     |

## Authentication

| Variable                                                        | Default                     | Notes                                                                                                                                                                                                                                                      |
| --------------------------------------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ECHOFORGE_API_KEYS`                                            | empty                       | Comma-separated accepted keys. Empty means every key is rejected                                                                                                                                                                                           |
| `TRUST_PROXY_HOPS`                                              | `1`                         | Proxies to skip in `X-Forwarded-For`. `2` behind CloudFront -> Function URL, `1` when the API is directly exposed                                                                                                                                           |
| `CLOUDFRONT_ORIGIN_VERIFY`                                      | unset                       | When set, HTTP requests missing the matching `x-cloudfront-origin-verify` header are rejected with 403. Terraform sets this on AWS so direct Function URL calls cannot bypass per-IP web-session limits; API-key clients should use the CloudFront/web URL |
| `VOICE_CLONING_RATE_LIMIT_REQUESTS_PER_MINUTE`                  | `10`                        | Per-IP limit on the voice routes                                                                                                                                                                                                                           |

## Web sessions

| Variable                                  | Default                      | Notes                                                                                      |
| ----------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------ |
| `WEB_SESSION_SIGNING_KEY`                 | none                         | At least 32 random bytes. Without it `/api/web/*` returns `503`                            |
| `VOICE_CONSENT_IP_SALT`                   | derived from the signing key | Salt for the `ipHash` in [voice-consent records](./clone-a-voice#voice-consent). See below |
| `TURNSTILE_SECRET_KEY`                    | none                         | Unset skips Turnstile. Local development only                                              |
| `WEB_SESSION_REQUIRE_TURNSTILE`           | `false` (Terraform: `true`)  | With no Turnstile secret, return `503` instead of skipping the check                       |
| `WEB_SESSION_TTL_SECONDS`                 | `43200` (12 h)               | Token lifetime                                                                             |
| `WEB_SESSION_MAX_AGE_SECONDS`             | `604800` (7 days)            | Refresh can't extend a session past this                                                   |
| `WEB_SESSION_REFRESH_GRACE_SECONDS`       | `3600` (1 h)                 | How long after expiry a token can still be refreshed                                       |
| `WEB_SESSION_MAX_ACTIVE_JOBS`             | `2`                          | Queued or running jobs per session                                                         |
| `WEB_SESSION_MAX_CLONES_PER_HOUR`         | `10`                         | Clones per session per hour                                                                |
| `WEB_SESSION_MAX_CREATES_PER_IP_PER_HOUR` | `20`                         | Sessions per IP per hour                                                                   |

### Voice-consent IP salt {#voice-consent-ip-salt}

Each web clone's [voice-consent record](./clone-a-voice#voice-consent) keeps the client IP only as `ipHash`: a hex HMAC-SHA256 of the address under a secret salt. The salt is what stops anyone with the table from simply hashing every IPv4 address to recover the IP.

By default the salt is derived from `WEB_SESSION_SIGNING_KEY` (an HMAC of a fixed label under it), so a deployment needs no extra secret and pays for none: every web clone already needs the signing key. Set `VOICE_CONSENT_IP_SALT` to pin the salt independently, for example before rotating the signing key, if hashes recorded before and after the rotation must stay comparable. Terraform doesn't set it. If neither is set, which can't happen for a web clone, no `ipHash` is stored.

## Accounts

See [Accounts](/api/accounts). Without all three `COGNITO_*` variables, `/api/auth/*` returns `503` and account tokens are refused; web sessions and API keys are unaffected. The account routes use the same `TURNSTILE_SECRET_KEY` as web sessions, but not `WEB_SESSION_REQUIRE_TURNSTILE`: they have their own `ACCOUNTS_REQUIRE_TURNSTILE`.

| Variable                     | Default | Notes                                                                                                                                                                             |
| ---------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `COGNITO_USER_POOL_ID`       | none    | e.g. `us-west-2_AbC123`. The region is read from it. Terraform: `cognito.tf`                                                                                                      |
| `COGNITO_CLIENT_ID`          | none    | The pool's confidential app client                                                                                                                                                |
| `COGNITO_CLIENT_SECRET`      | none    | That client's secret. Only the API holds it, so Cognito refuses calls that skip it                                                                                                |
| `ACCOUNTS_REQUIRE_TURNSTILE` | `true`  | With no Turnstile secret, sign up, log in, forgot password and resend code return `503`. Set `false` only for local development and tests to skip the check. Not set by Terraform |

## Credits

See [Credits](/api/credits). Credits need the DynamoDB job store. The in-memory store keeps them too, for development and tests.

| Variable                           | Default | Notes                                                                                                                                                     |
| ---------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VOICE_CREDITS_ENABLED`            | `true`  | `false` turns credits off: no balance, no `402`, and every clone is downloadable                                                                          |
| `VOICE_CREDITS_USER_DAILY_MINUTES` | `15`    | A logged-in user's minutes of audio per UTC day                                                                                                           |
| `VOICE_CREDITS_ANONYMOUS_MINUTES`  | `5`     | An anonymous visitor's minutes, also the daily cap shared by all anonymous tabs on one IP                                                                 |

## Clone-finished emails

See [Clone-finished emails](/api/accounts#clone-finished-emails) (#120). A signed-in user whose clone was expected to take over `VOICE_NOTIFY_MIN_SECONDS` gets one email when it completes or fails, unless they turned the emails off in Settings. Emails are off unless both `VOICE_NOTIFY_SITE_URL` and the `COGNITO_*` variables are set, and, with `ses`, `VOICE_NOTIFY_FROM`.

| Variable                   | Default | Notes                                                                                                                                                                                                                                                |
| -------------------------- | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VOICE_NOTIFY_MAILER`      | `log`   | `ses` sends with Amazon SES, `log` only logs that an email would have gone out (no address, no body), `off` sends nothing. Terraform sets `ses` when `notify_sender_email` is set, else `off`. Tests use a fake mailer, so CI never sends email      |
| `VOICE_NOTIFY_FROM`        | none    | The verified SES sender address. `ses` without it is treated as `off`. Terraform: `notify_sender_email`                                                                                                                                              |
| `VOICE_NOTIFY_SITE_URL`    | none    | The site's public URL, e.g. `https://d111111abcdef8.cloudfront.net`; the email links to `<url>/#/history/<jobId>`. Emails are off without it. Terraform: `notify_site_url`, else `https://<web_custom_domain>`, else the deploy workflow's `web_url` |
| `VOICE_NOTIFY_MIN_SECONDS` | `300`   | Only clones whose estimate (`estimatedTime`) is over this get an email; about 423 Latin characters at the default CPU estimate. Terraform: `notify_min_seconds`                                                                                     |

Cognito's own sign-up and password-reset emails need no API variable: Cognito sends them itself. The Terraform variable `cognito_ses_email` (default `false`) moves them from Cognito's built-in sender, about 50 a day, onto the same SES sender ([AWS › Cognito's own emails](/deploy/aws/notifications#cognito-s-own-emails), #147).

`JOB_FAILURE_CLEANUP` (below) decides how the email is triggered too: `stream` sends it from the jobs table stream, `inline` straight after the API's own write to `completed` or `failed`.

## Jobs

| Variable                                                                               | Default                                                                        | Notes                                                                                                                                                                                                                                         |
| -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `JOB_STORE`                                                                            | `memory`                                                                       | `memory` or `dynamodb`. See [Job store](/components/job-store)                                                                                                                                                                                |
| `DYNAMODB_TABLE`                                                                       | `echoforge-voice-jobs`                                                         | DynamoDB jobs table                                                                                                                                                                                                                           |
| `DYNAMODB_WEB_SESSIONS_TABLE`                                                          | `echoforge-web-sessions`                                                       | DynamoDB web-session table                                                                                                                                                                                                                    |
| `DYNAMODB_ENDPOINT`                                                                    | none                                                                           | DynamoDB Local only, for example `http://127.0.0.1:8000`                                                                                                                                                                                      |
| `VOICE_JOB_LAUNCHER`                                                                   | `ecs` when `CLOUD_PROVIDER=aws`, else `local`                                  | `local` runs inference in-process through `VOICE_INFERENCE_URL`; `ecs` launches CPU Fargate or optional EC2 GPU tasks                                                                                                                         |
| `CLONE_JOBS_QUEUE_URL`                                                                 | none                                                                           | SQS queue that jobs are queued on when `CLOUD_PROVIDER=aws` (`terraform output job_queue_urls`). Unset `CLOUD_PROVIDER` keeps the in-memory queue                                                                                             |
| `ECS_CLUSTER`, `VOICE_CLONE_ECS_TASK_DEFINITION`, `ECS_SUBNETS`, `ECS_SECURITY_GROUPS` | none                                                                           | Required when `VOICE_JOB_LAUNCHER=ecs`                                                                                                                                                                                                        |
| `VOICE_CLONE_ECS_GPU_TASK_DEFINITION`, `ECS_GPU_CAPACITY_PROVIDER`                     | none                                                                           | Optional GPU task definition and EC2 capacity provider when `voice_gpu_enabled = true` (#73)                                                                                                                                                  |
| `VOICE_JOB_MAX_CONCURRENT`                                                             | `4`                                                                            | Clone tasks running at once, across everyone                                                                                                                                                                                                  |
| `VOICE_JOB_LEASE_MS`                                                                   | `600000` (10 min)                                                              | How long a dispatched job may go without a heartbeat                                                                                                                                                                                          |
| `VOICE_JOB_DEADLINE_SECONDS`                                                           | none                                                                           | Time limit for one clone. Sets the text-length limit; unset means no limit                                                                                                                                                                    |
| `VOICE_JOB_HEARTBEAT_TIMEOUT_MS`                                                       | `180000` (3 min)                                                               | The sweep fails a running job whose `heartbeatAt` is older                                                                                                                                                                                    |
| `VOICE_JOB_HEARTBEAT_SECONDS`                                                          | `30`                                                                           | How often a clone worker beats. Set the same value for the API and the worker (Terraform sets both from one local); the API derives the part heartbeat timeout from it                                                                        |
| `VOICE_JOB_PART_HEARTBEAT_TIMEOUT_MS`                                                  | 2.5 × `VOICE_JOB_HEARTBEAT_SECONDS` (`75000`)                                  | The sweep fails a split clone when one unfinished part's own heartbeat is older ([#132](/performance/#when-a-part-fails)). A value under 2.5 beats would fail healthy parts, so the API raises it to 2.5 beats and logs a warning at start-up |
| `VOICE_JOB_SWEEP_ACTIVE_LIMIT`                                                         | `500`                                                                          | Most running jobs one sweep checks for stale parts and the hard limit; past it the sweep logs a warning                                                                                                                                       |
| `JOB_FAILURE_CLEANUP`                                                                  | `inline`                                                                       | `stream` on AWS (Lambda): the jobs table stream triggers failure cleanup and clone-finished emails. `inline`: the API does both straight after its own terminal write (local, tests)                                                          |
| `VOICE_JOB_HARD_LIMIT_MARGIN_SECONDS`                                                  | `600`                                                                          | Hard upper limit: a running clone fails at estimate × 2 plus this                                                                                                                                                                             |
| `VOICE_JOB_MAX_RUNTIME_SECONDS`                                                        | `VOICE_JOB_DEADLINE_SECONDS`, else `10800` (3 h)                               | Cap on the hard upper limit, and the limit for a job without an estimate                                                                                                                                                                      |
| `VOICE_INFERENCE_URL`, `VOICE_INFERENCE_TIMEOUT_MS`, `VOICE_INFERENCE_AUTH`            | none                                                                           | The inference service, for the local launcher                                                                                                                                                                                                 |

## Time estimates and splitting

The CPU defaults are the Chatterbox rates measured on AWS Graviton Fargate (#158); see [Performance](/performance/#aws-fargate-cpu-with-chatterbox). The GPU timing values are inherited estimates from an earlier benchmark and have not been measured with Chatterbox. At the 5,000-character text limit, the default CPU estimate is about 2,360 seconds, below AWS's 4,500-second GPU threshold; with GPU enabled, a valid clone is therefore routed to GPU only when warm. Chatterbox does not transcribe the reference, so the legacy transcription allowance variables below are ignored.

| Variable                            | Default | Notes                                                                                                                                         |
| ----------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `VOICE_CLONE_STARTUP_SECONDS`       | `110`   | Fixed task/model startup and upload allowance in the current Chatterbox estimate (#158)                                                       |
| `VOICE_CLONE_SECONDS_PER_CHAR`      | `0.45`  | Generation time per character (Chatterbox on Graviton, #158)                                                                                  |
| `VOICE_CLONE_TRANSCRIBE_SECONDS`  | none    | Legacy transcription allowance; ignored since #121                                                                                              |
| `VOICE_SPLIT_THRESHOLD_SECONDS`     | `1800`  | Clones expected to take longer are split                                                                                                      |
| `VOICE_SPLIT_TARGET_SECONDS`        | `1200`  | Aim for parts of about this long                                                                                                              |
| `VOICE_SPLIT_MAX_PARTS`             | `4`     | `1` turns splitting off                                                                                                                       |
| `VOICE_SPLIT_ASSEMBLE_SECONDS`      | `30`    | Time to join the parts                                                                                                                        |
| `VOICE_GPU_THRESHOLD_SECONDS`       | none    | Clones expected to take longer go to the GPU. Unset means no GPU routing. AWS Terraform default is `4500` when GPU is enabled.                |
| `VOICE_GPU_STARTUP_SECONDS`         | `600`   | Legacy GPU startup estimate used for routing/ETA; AWS Terraform uses `370`. Not measured with Chatterbox.                                     |
| `VOICE_GPU_SECONDS_PER_CHAR`        | `0.05`  | Legacy GPU generation estimate; AWS Terraform uses `0.035`. Not measured with Chatterbox.                                                     |
| `VOICE_GPU_TRANSCRIBE_SECONDS`    | none    | Legacy transcription allowance; ignored since #121                                                                                            |
| `VOICE_GPU_MAX_CONCURRENT`          | `1`     | GPU clones running at once.                                                                                                                   |
| `VOICE_GPU_SCALEUP_TIMEOUT_SECONDS` | unset   | Required for AWS GPU when enabled; set from a cold-start benchmark before enabling GPU. Pending/unclaimed tasks fall back after this timeout. |

AWS Terraform supplies GPU routing/time-model values from `voice_gpu_*` only when `voice_gpu_enabled = true`; otherwise GPU routing is off. Use AWS variable defaults for normal deployments (`voice_gpu_threshold_seconds=4500`, instance fallback `g4dn.xlarge,g6.xlarge,g5.xlarge`, `voice_gpu_max_instances=2`); set `voice_gpu_scaleup_timeout_seconds` from measured cold-start data before enabling.

## Voice enhancement {#voice-enhancement}

[Enhancement jobs](/api/enhance) (#162) run on the CPU task unless a mode is explicitly routed to the GPU. Their estimate is a fixed start-up plus a rate per second of recording, and the longest recording accepted follows from the rate and per-mode cap. Settings that differ by mode are named after it (`DENOISE`, `STRONG_DENOISE` (#168), `REMOVE_MUSIC` (#169), `RESTORE` (#170)). The defaults and measurements are documented in [Voice enhancement performance](/performance/enhancement). Terraform sets each from the `voice_enhance_*` variable of the same name.

| Variable                                   | Default | Notes                                                                                                                                                                    |
| ------------------------------------------ | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `VOICE_ENHANCE_STARTUP_SECONDS`            | `90`    | Fixed seconds per job: task start, selected mode's model copy/load, and the slower first model call |
| `VOICE_ENHANCE_DENOISE_SECONDS_PER_SECOND` | `0.075` | Processing seconds per second of recording for `denoise`, including encoding and uploading the result                                                                    |
| `VOICE_ENHANCE_MAX_PROCESSING_SECONDS`     | `270`   | Most processing time one job is planned for; the longest recording is this divided by the rate (3,600 s with the defaults), and shorter when `VOICE_JOB_DEADLINE_SECONDS` is set |
| `VOICE_ENHANCE_DENOISE_CREDIT_RATE`        | `0.25`  | Credit seconds charged per second of recording for `denoise`: 15 credit seconds per minute of recording. See [Credits](/api/credits#enhancements)                          |
| `VOICE_ENHANCE_STRONG_DENOISE_SECONDS_PER_SECOND` | `1.2` | Conservative processing estimate for `strong_denoise` (#168), pending a Fargate benchmark. |
| `VOICE_ENHANCE_STRONG_DENOISE_MAX_PROCESSING_SECONDS` | `600` | Per-mode cap, overriding the shared cap: 500 s (8 min 20 s) of input at the default rate. |
| `VOICE_ENHANCE_STRONG_DENOISE_CREDIT_RATE` | `1.0` | Credit seconds charged per second of input for `strong_denoise`. |
| `VOICE_ENHANCE_REMOVE_MUSIC_SECONDS_PER_SECOND` | `7` | Processing seconds per second of recording for `remove_music` (#169), including encoding and uploading the result |
| `VOICE_ENHANCE_REMOVE_MUSIC_MAX_PROCESSING_SECONDS` | `2100` | Replaces `VOICE_ENHANCE_MAX_PROCESSING_SECONDS` for `remove_music`: 300 s (five minutes) of recording with the defaults |
| `VOICE_ENHANCE_REMOVE_MUSIC_CREDIT_RATE` | `1` | Credit seconds charged per second of recording for `remove_music`: a minute of credits per minute of recording |
| `VOICE_ENHANCE_RESTORE_SECONDS_PER_SECOND` | `16` | Conservative estimate for `restore` (#170): local 4-thread WSL RTF was 9.612, and Graviton ran #169's model about 1.45 times slower than a local CPU; deployed Fargate CPU and T4 remain unmeasured. |
| `VOICE_ENHANCE_RESTORE_MAX_PROCESSING_SECONDS` | `2400` | Per-mode cap, allowing 150 s (2.5 minutes) of input at the default rate. |
| `VOICE_ENHANCE_RESTORE_CREDIT_RATE` | `1` | Credit seconds charged per second of `restore` input. |

GPU routing for enhancement (#186) reuses the clone GPU switch: `VOICE_GPU_THRESHOLD_SECONDS` must be set (Terraform sets it when `voice_gpu_enabled = true`). When routing is on, a heavy mode (strong_denoise, remove_music, restore) uses the GPU task when its CPU estimate is over the threshold, its recording is longer than the mode's CPU limit (#204), or a warm GPU has a free slot; `denoise` never routes to the GPU. A GPU job falls back to the CPU task when the GPU slots are full or the GPU cannot start it in time, if the recording fits the CPU limit; a longer one waits for a GPU slot, and fails with its credits refunded if the GPU cannot start it. Per-mode GPU estimates:

| Variable | Default | Notes |
|---|---|---|
| `VOICE_ENHANCE_GPU_STARTUP_SECONDS` | `280` | GPU task startup including the cold start; used for every GPU-routed enhancement. |
| `VOICE_ENHANCE_GPU_THRESHOLD_SECONDS` | `0` (inherit `VOICE_GPU_THRESHOLD_SECONDS`) | CPU estimate above which a mode routes to the GPU. |
| `VOICE_ENHANCE_STRONG_DENOISE_GPU_SECONDS_PER_SECOND` | `0.025` | GPU processing rate for strong_denoise (T4 measured 0.021). |
| `VOICE_ENHANCE_STRONG_DENOISE_GPU_MAX_PROCESSING_SECONDS` | `180` | Per-mode GPU cap: two hours of audio at the default rate. |
| `VOICE_ENHANCE_REMOVE_MUSIC_GPU_SECONDS_PER_SECOND` | `0.12` | GPU processing rate for remove_music (T4 measured 0.08-0.09, #169). |
| `VOICE_ENHANCE_REMOVE_MUSIC_GPU_MAX_PROCESSING_SECONDS` | `864` | Per-mode GPU cap: two hours of audio at the default rate. |
| `VOICE_ENHANCE_RESTORE_GPU_SECONDS_PER_SECOND` | `0.34` | GPU processing rate for restore (T4 measured 0.28-0.29). |
| `VOICE_ENHANCE_RESTORE_GPU_MAX_PROCESSING_SECONDS` | `2450` | Per-mode GPU cap: two hours of audio at the default rate. |

## Legacy

The API still reads a set of `VOICE_CLONING_*` variables from before the ECS job design. They tune the in-process processor that the [admin routes](./admin) report on. The defaults live in [`config/voice.config.ts`](https://github.com/Aja-s-Org/EchoForge/blob/main/apps/backend-api/src/config/voice.config.ts).
