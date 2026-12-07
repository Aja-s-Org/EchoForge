# EchoForge on AWS

Terraform for the AWS foundation (#72), the base the other AWS issues add to.
The old starter configuration (default VPC, one always-on ECS service, port
3000 open to the world) has been replaced.

## What this creates

| Resource                                                                   | Purpose                                                                                                                    |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `aws_s3_bucket.tf_state` (in `bootstrap/`)                                 | Terraform state, versioned, encrypted and locked with S3 native locking                                                    |
| `aws_vpc.main` and two `aws_subnet.public`                                 | Dedicated VPC across two AZs, no NAT gateway                                                                               |
| `aws_vpc_endpoint.s3`, `aws_vpc_endpoint.dynamodb`                         | Free gateway endpoints so AWS traffic stays off the internet path                                                          |
| `aws_security_group.worker`                                                | Clone workers: **no inbound rules**, egress for AWS APIs                                                                   |
| `aws_ecr_repository.images`                                                | `backend-api`, `voice-inference` and `voice-inference-gpu` repositories                                                    |
| `aws_ecr_lifecycle_policy.images`                                          | Keeps the last 3 `inputs-*` images (and 3 older `v*`-only ones), expires untagged layers                                   |
| `aws_iam_openid_connect_provider.github`                                   | GitHub Actions OIDC, no long-lived AWS keys                                                                                |
| `aws_iam_role.deploy`                                                      | Deploy role limited to this repository's release tags (#80)                                                                |
| `aws_budgets_budget.monthly`                                               | Account-wide budget with email alerts                                                                                      |
| `aws_cloudwatch_log_group.this`                                            | API and worker log groups with 14-day retention                                                                            |
| `aws_s3_bucket.samples`                                                    | Uploaded samples and generated audio, deleted after 1 day; CORS for the web origins ([Storage](#storage))                  |
| `aws_s3_bucket.models`                                                     | Model files the clone worker copies at startup (`model_bucket_uri`)                                                        |
| `aws_dynamodb_table.voice_jobs`                                            | One item per clone job, including split parts; on-demand billing, 24-hour TTL                                              |
| `aws_dynamodb_table.web_sessions`                                          | Browser-tab session records used by the per-IP creation limit; on-demand billing, TTL                                      |
| `aws_iam_policy.storage_api`, `aws_iam_policy.storage_worker`              | Bucket access for the API (#78) and worker (#76) roles                                                                     |
| `aws_iam_policy.dynamodb_api`, `aws_iam_policy.dynamodb_worker`            | Job-table access for the API and worker                                                                                    |
| `aws_sqs_queue.clone_jobs` (+ DLQ)                                         | Standard queue the API sends new jobs to; at the cap a job is retried after `clone_jobs_retry_seconds` ([Queues](#queues)) |
| `aws_sqs_queue.job_events` (+ DLQ)                                         | FIFO queue for worker progress events, one message group per job                                                           |
| `aws_iam_policy.queue_api`, `aws_iam_policy.queue_worker`                  | Queue access for the API (#78) and worker (#76) roles                                                                      |
| `aws_scheduler_schedule.sweep`                                             | Runs the job sweep every minute once `sweep_schedule_enabled` is on (#78)                                                  |
| `aws_ecs_cluster.this`                                                     | Fargate cluster for clone workers (#76)                                                                                    |
| `aws_ecs_task_definition.voice_inference_cpu`                              | CPU clone task, 4 vCPU / 16 GiB, 30 GiB ephemeral storage (#76)                                                            |
| `aws_ecs_task_definition.voice_inference_gpu`                              | Optional EC2 task reserving one GPU, using the CUDA image (#73)                                                            |
| `aws_ecs_capacity_provider.gpu`, `aws_autoscaling_group.ecs_gpu`           | Optional scale-from-zero GPU capacity using ordered g4dn/g6/g5 instance choices (#73)                                      |
| `aws_launch_template.ecs_gpu`, `aws_iam_instance_profile.ecs_gpu_instance` | ECS GPU-optimized AMI and the EC2 container-instance identity (#73)                                                        |
| `aws_iam_role.ecs_task` / `ecs_task_execution`                             | Worker task/execution roles with storage, DynamoDB and queue access (#76)                                                  |
| `aws_iam_policy.ecs_api`                                                   | API permission to run/stop clone tasks and inspect GPU capacity (#73, #76, #78)                                            |
| `aws_lambda_function.api`                                                  | Backend API Lambda (HTTP Function URL + SQS/sweep handlers) (#78)                                                          |
| `aws_lambda_function_url.api`                                              | HTTPS API origin; direct HTTP requests are rejected, use `web_url` (#79)                                                   |
| `aws_secretsmanager_secret.*`                                              | Web-session signing key, API keys, Turnstile secret (#78)                                                                  |
| `aws_iam_role.api_lambda`                                                  | API Lambda execution role with least-privilege storage/queue/DynamoDB/ECS/secrets access (#78)                             |
| `aws_cognito_user_pool.accounts`                                           | Lite-tier user pool for email/password accounts, codes sent by Cognito's built-in email (#114)                             |
| `aws_cognito_user_pool_client.web`                                         | App client with a secret only the API Lambda holds, so account calls go through the API (#114)                             |
| `aws_cognito_user_group.admin`, `aws_lambda_function.admin_bootstrap`      | Admin group and the post-confirmation trigger that adds `admin_emails` to it ([First admin](#first-admin), #117)           |
| `aws_s3_bucket.web`                                                        | Private bucket for `dist/apps/web`, readable only by CloudFront through OAC ([Web app](#web-app))                          |
| `aws_cloudfront_distribution.web`                                          | Serves the site, forwards `/api/*` to the Function URL, SPA fallback and security headers (#79)                            |
| `aws_cloudfront_function.web_spa`                                          | Rewrites client-side routes without a file extension to `index.html` (#79)                                                 |
| `aws_cloudfront_response_headers_policy.web`, `.web_assets`                | `nosniff`, `DENY` framing, referrer policy and a one-year asset cache (#79)                                                |
| `aws_acm_certificate.web` (optional)                                       | Validated `us-east-1` certificate for `web_custom_domain` (#79)                                                            |

## Region

`aws_region` defaults to `us-west-2`, where `g6` (NVIDIA L4) instances are
available for GPU clones (#73). The region is a variable everywhere in the
resources; the only literal copy is in the S3 backend block in `versions.tf`,
because Terraform backend blocks cannot use variables. Keep the two in step if
you change region.

## One-time setup

The state bucket cannot be created by the configuration that uses it, so it has
its own small root with local state:

```bash
cd infrastructure/aws/bootstrap
terraform init
terraform apply
```

The bucket name is committed in `bootstrap/terraform.tfvars` and
`../versions.tf`, so a clean checkout can then initialise the main root
directly:

```bash
cd infrastructure/aws
terraform init
terraform plan
terraform apply
```

Run the first main apply as an administrator: it creates the GitHub OIDC
provider and the deploy role. Later applies can use the deploy role from the
release workflow.

`bootstrap/terraform.tfstate` is local and git-ignored. Keep it: without it
Terraform no longer knows about the bucket (which has `prevent_destroy`). To
move the bucket name, change `bootstrap/terraform.tfvars`, `terraform.tfvars`
and the backend block in `versions.tf` together.

### If the account already has a GitHub OIDC provider

An AWS account can only have one provider per URL. If another project already
created `https://token.actions.githubusercontent.com`, import it instead of
letting Terraform create a second one:

```bash
terraform import aws_iam_openid_connect_provider.github \
  arn:aws:iam::<account-id>:oidc-provider/token.actions.githubusercontent.com
```

### Budget email

Set `budget_alert_email` in `terraform.tfvars` before the first apply. AWS
emails the address to confirm the subscription. The budget covers the whole
account, so spend from other projects counts too; adjust
`monthly_budget_usd` (default `50`) as needed.

### First admin

Set the `ADMIN_EMAILS` GitHub secret (or variable) to a comma-separated list of
addresses, or `admin_emails` in `terraform.tfvars`. An account joins the
`admin` Cognito group when it confirms one of them. For an account that already
exists:

```bash
aws cognito-idp admin-add-user-to-group --region us-west-2 \
  --user-pool-id "$(terraform output -raw cognito_user_pool_id)" \
  --username <email-or-sub> --group-name admin
```

The user sees the change after logging in again. Adding the trigger updates the
user pool in place; it is never replaced. Details:
[AWS accounts › Admins](../../docs/deploy/aws/accounts.md#admins).

### Clone-finished emails

Optional (#120). Set the `NOTIFY_SENDER_EMAIL` GitHub secret (or variable), or
`notify_sender_email` in a gitignored `secrets.auto.tfvars`, to the address the
emails come from, and deploy. Then, by hand:

1. Click the verification link SES emails to that address.
2. Request SES production access in the SES console. Until AWS grants it, SES
   only delivers to verified addresses.

Empty (the default) creates nothing and sends nothing. The `custom:notify_long`
attribute it adds to the user pool is added in place. Details:
[AWS clone-finished emails](../../docs/deploy/aws/notifications.md).

## Deploy identity

`terraform output -raw deploy_role_arn` is the role GitHub Actions assumes. Its
trust policy only accepts tokens whose `sub` matches
`repo:Aja-s-Org/EchoForge:ref:refs/tags/v*`: this repository's release tags.
Change `github_deploy_refs` if the release workflow uses a GitHub environment
(for example `environment:release`) or a different ref.

The role has `PowerUserAccess` plus an inline policy for the IAM operations
Terraform needs, limited to `echoforge*` names. That mirrors the broad GCP
deploy service account: anyone who can push a release tag can change the
stack. Remove the OIDC provider or tighten the trust policy to stop deploys.

The release workflow, `.github/workflows/deploy-aws.yml` (#80), runs on every
release tag. It pushes images as `<repository-url>:inputs-<hash>` (plus the
release tag) only when their inputs changed, stages new model files, and
applies this configuration with each image's `inputs-<hash>` tag in
`backend_api_image_tag`, `voice_inference_image_tag` and
`voice_inference_gpu_image_tag` (#143). It stays off until the
`AWS_DEPLOY_ROLE_ARN` repository variable is set to
`terraform output -raw deploy_role_arn` and `DEPLOY_TARGET` is `aws` (#82;
`gcp` sends releases to Google Cloud instead). See
[Release and deploy](../../docs/deploy/release.md#aws).

Changes to the deploy role itself (`ci.tf`) can't be applied by the workflow:
the role is denied changes to its own permissions. Apply those as an
administrator.

## Images and retention

The three repositories are immutable: a tag cannot be overwritten. The release
workflow tags each image `inputs-<hash>`, a hash of everything that goes into
it (`scripts/image-inputs.mjs`), and builds it only if that tag isn't in ECR
yet; a reused image just gets the release tag added (#143). Each architecture
is built on a native runner and pushed by digest, without a tag, then tagged
(the CPU worker's two halves merged into one multi-architecture manifest), so
no per-architecture tags land in the repositories (#146). See
[Image tags and skipped builds](../../docs/deploy/aws/release.md#image-tags-and-skipped-builds).

The lifecycle policy keeps the newest `ecr_release_images_to_keep` `inputs-*`
images by push time and the newest `ecr_release_images_to_keep` images with a
`v*` tag, and expires untagged layers after seven days. ECR applies the first
rule whose tag filter matches an image, so the `v*` rule never expires an
`inputs-*` image, even one carrying many release tags. New images carry `v*`
tags too, though, so they count toward the `v*` rule's newest N: images pushed
before #143 (which only have `v*` tags) expire once N newer `v*`-tagged images
of any kind have been pushed. Images are only pushed when their inputs change,
so the deployed image is the newest one unless deploys pushed images and then
failed before `apply`, or after a rollback (see
[Roll back or redeploy](../../docs/deploy/aws/release.md#roll-back-or-redeploy)).
Repositories use `force_delete = true` so a teardown is not blocked by leftover
images.

## Storage

Clients upload samples straight to `samples_bucket_name` with a presigned POST
whose policy enforces `content-length-range` (1 byte to `VOICE_SAMPLE_MAX_BYTES`),
because S3 cannot enforce a size on a presigned PUT. Results are downloaded
with a 15-minute presigned GET. The API only signs.

- **Retention:** everything in the samples bucket (`uploads/`, `voice_samples/`,
  `voice_results/`) expires after 1 day. S3 applies lifecycle rules
  asynchronously, so an object can outlive that by up to about a day.
- **CORS:** `cors_origins` lists extra browser origins (default
  `http://localhost:4200`, for the dev server). The CloudFront domain and any
  custom web domain are added automatically, because the browser uploads
  straight to this bucket from the page (#79).
- **Access:** both buckets block public access, are encrypted (SSE-S3) and
  refuse plain HTTP. The API and worker roles get `storage_policy_arns`.
- **Models:** stage the pinned files once, with your admin profile:

  ```bash
  MODEL_BUCKET="$(terraform -chdir=infrastructure/aws output -raw model_bucket_uri)" \
    npx nx run voice-inference:stage-models
  ```

## Queues

The job pipeline matches GCP, with SQS in place of Pub/Sub and EventBridge
Scheduler in place of Cloud Scheduler. The API Lambda (#78) consumes both
queues through SQS event source mappings and handles the sweep, all in
`apps/backend-api/src/lambda.ts`. Nothing reaches it over HTTP: on AWS the
`/internal/*` routes return 404.

- **clone-jobs** (standard): the API sends `{ jobId }`. A job at the
  concurrency cap, or whose launch failed, is reported as a batch item
  failure and offered again after `clone_jobs_retry_seconds` (60). After
  `clone_jobs_max_receives` (60) deliveries it moves to the dead-letter queue;
  the sweep republishes any job still queued 30 minutes after its last
  publish, so it is not lost.
- **job-events** (FIFO): the worker sends events with `MessageGroupId = jobId`
  and a deduplication ID from (job, execution, part, seq). A failed event
  holds back the rest of its batch so a job never moves out of order; the
  store also ignores duplicate and older events. After 5 failures an event is
  dead-lettered.
- **#78 wiring:** the API Lambda has SQS event source mappings with
  `ReportBatchItemFailures` for both queues, timeout at or below
  `clone_jobs_retry_seconds`, queue/storage/DynamoDB/ECS/secrets access, and
  the sweep schedule enabled by default. The Function URL serves HTTP; `/internal/*`
  HTTP routes return 404 on AWS.
- **For #76:** attach `queue_policy_arns.worker` to the task role and set
  `CLOUD_PROVIDER=aws` and `JOB_EVENTS_QUEUE_URL`.
- **Access:** queues use SQS-managed encryption and refuse plain HTTP.

The deploy role may pass `echoforge-*` roles to EventBridge Scheduler and
Lambda (added in #75); apply that change to `ci.tf` as an administrator.

## DynamoDB job store

`voice_jobs_table_name` and `web_sessions_table_name` are the AWS equivalents of the Firestore `voice-jobs` and `web-sessions` collections. Both tables use on-demand billing and point-in-time recovery. Their TTL attribute is `expiresAt` (epoch seconds), one day after a job or session is created. DynamoDB TTL deletion is asynchronous, so both stores also treat an expired item as gone when they read it.

The API selects DynamoDB with `JOB_STORE=dynamodb`, and defaults `DYNAMODB_TABLE` and `DYNAMODB_WEB_SESSIONS_TABLE` to the Terraform table names. The worker also selects DynamoDB with `JOB_STORE=dynamodb` and uses the same `DYNAMODB_TABLE`. `DYNAMODB_ENDPOINT` (or `AWS_ENDPOINT_URL`) is only for local development.

Job writes are optimistic and transactional: every job item has an internal version, claims and events require that version to match, and dispatch reservations update a per-backend task counter with a cap condition in the same `TransactWriteItems` call. Both the API and worker retry a lost version conflict and reread the job. Split-part claims are conditional on the part not being claimed, so two racing tasks cannot clone the same part. Web-session limits use versioned counter items in the same transaction as the job or session `Put`; terminal, deleted and expired jobs release their active count, so parallel requests cannot pass the per-IP or per-tab caps.

`voice-jobs` has GSIs for status listings and per-session job queries, plus status/range indexes for heartbeat, lease and queued sweep cutoffs. `web-sessions` has a `clientIp-index` for recent-session queries. The API and worker policies are in `dynamodb_policy_arns`.

To run the contract tests locally, start DynamoDB Local and set `DYNAMODB_ENDPOINT` (for example `http://127.0.0.1:8000`):

```bash
npx nx test backend-api
cd apps/voice-inference && PYTHONPATH=src python3 -m pytest
```

## ECS clone workers

The API launches one Fargate task per clone part with `RunTask`, passing `JOB_ID` and `PART_INDEX` in container overrides. ECS has no Cloud Run-style task index, so `PART_INDEX` is explicit and the worker falls back to `CLOUD_RUN_TASK_INDEX` for GCP. Before the first `RunTask`, the API writes an `ecsLaunch` gate to the job metadata; workers wait for it to become `ready` before claiming, and exit if it becomes `aborted`. If a later `RunTask` fails or returns no task ARN, the API marks the gate aborted and stops any tasks already started.

The CPU task definition is 4 vCPU / 16 GiB with 30 GiB ephemeral storage and `TORCH_NUM_THREADS=4`, sized for the model copy and CPU inference. The task role has the same scoped storage, DynamoDB and queue permissions as the GCP worker service account. The sweep marks stale/expired jobs failed or requeued; `StopTask` for the task ARNs recorded in job metadata comes from the requeue path and, for failed jobs, from the [failure cleanup stream](#failure-cleanup-stream), because ECS has no task timeout. Model copy vs Mountpoint-for-S3 startup tradeoff is tracked in #81.

Set `voice_inference_image_tag` and `backend_api_image_tag` (and optionally `voice_inference_gpu_image_tag`, which defaults to `voice_inference_image_tag`) to pushed image tags before applying Terraform: `inputs-<hash>` tags as the release workflow uses, or `v*` release tags (ECR repositories are immutable, so `:latest` is not usable). The API Lambda (#78) is configured with these ECS/queue/DynamoDB/storage env vars by Terraform and has `ecs_api_policy_arn` attached.

## GPU clones

GPU clones are **off by default** (`voice_gpu_enabled = false`). CPU clones stay
on Fargate. When enabled, Terraform creates an ECS capacity provider backed by
an EC2 Auto Scaling group using the ECS-optimized AL2023 GPU AMI. The ASG starts
at zero; the ordered on-demand choices are `g4dn.xlarge`, `g6.xlarge`, then
`g5.xlarge`, with the group capped at `voice_gpu_max_instances` (2 by default).
ECS managed scaling launches capacity for GPU tasks and scales it back in after
the idle window. The account needs sufficient G/VT vCPU quota in `aws_region`.

The existing release workflow builds `voice-inference-gpu`. The ECS GPU task
overrides that image's Vertex entrypoint with `python -m voice_inference.worker`,
reserves one GPU, and runs Chatterbox locally on CUDA. It uses bridge networking
with no task ENI or per-task public IP; the container shares its EC2 host's
public egress, so SQS and other AWS APIs work without NAT or paid interface
endpoints. GCP keeps its separate Vertex endpoint path.

The API routes jobs to GPU when their CPU estimate exceeds
`voice_gpu_threshold_seconds` (4,500 seconds by default; at Chatterbox's CPU
rate no text of up to 5,000 characters reaches it, #158), or when a warm ECS
instance has a free GPU. If GPU slots are full or `RunTask` fails, a
CPU-eligible job is changed to CPU immediately; text beyond the CPU limit stays
queued for GPU capacity. The one-minute sweep checks pending or
running-but-unclaimed GPU tasks and, after `voice_gpu_scaleup_timeout_seconds`,
stops them and queues CPU-eligible jobs on CPU. The job store's atomic claim
ensures that a late GPU task and a CPU task cannot both run the same job.
Fallback logs a reason, increments the `gpuFallbackJobs` admin metric, and
updates `estimatedTime` in subsequent job-status responses.

The startup (`370` seconds), generation (`0.035` seconds per character) and
threshold defaults come from the `g4dn.xlarge` benchmark in
[Performance › AWS GPU estimates](../../docs/performance#aws-gpu-estimates);
the threshold is where a cold GPU clone and a Fargate clone cost the same.
`voice_gpu_scaleup_timeout_seconds` has no default when GPU is enabled;
`terraform.tfvars` sets it to `600` from the slowest measured cold start (332
seconds). Setting `voice_gpu_enabled = false` removes the optional GPU
task and capacity provider; CPU remains available.

## API Lambda

The backend API runs as a single Node.js Lambda behind a Function URL (HTTPS, scales to zero). The same function handles HTTP requests, SQS clone-jobs/job-events through event source mappings (`ReportBatchItemFailures`), the jobs table stream's failed jobs, and the EventBridge sweep. `/internal/*` HTTP routes return 404 on AWS; queue/schedule invocations go directly to the Lambda handler.

### Failure cleanup stream

Every route to a failed clone (a part's `failed` event, the sweep, or a worker's fallback write when it can't publish) ends in a write that moves the job item's `status` to `failed`. The `voice_jobs` table has a DynamoDB Stream (`NEW_AND_OLD_IMAGES`), and `aws_lambda_event_source_mapping.job_failures` feeds it to the API Lambda with a filter that passes only `MODIFY` records whose new image is `failed` and whose old image was not. The Lambda then stops the job's ECS tasks, deletes `voice_results/<job>-*` and frees a slot a worker's own write left behind (#132, see [When a part fails](../../docs/performance/index.md#when-a-part-fails)). `JOB_FAILURE_CLEANUP=stream` tells the API not to clean up inline as well.

- **In place.** Turning the stream on is an `UpdateTable` (StreamSpecification), so the plan shows the table `updated in-place`, not replaced; the deploy's replacement guard would refuse a replacement anyway.
- **Mapping.** Starting position `LATEST`, batch size 5, no batching window, `bisect_batch_on_function_error`, 3 retries and a 1-hour maximum record age, with `ReportBatchItemFailures`. Cleanup is idempotent, so retries are harmless; a record is reported for a retry only when a task couldn't be stopped, the job couldn't be read or the slot couldn't be freed.
- **IAM.** The API role gets `dynamodb:DescribeStream`, `GetRecords` and `GetShardIterator` on this table's stream ARN, and `ListStreams` (which has no resource scope). The worker role gets `s3:DeleteObject` on `voice_results/*`, so a worker that finds its job failed right after an upload deletes what it wrote.
- **Cost.** Streams themselves are free, Lambda reads of them are free, and filtered-out records aren't billed, so the Lambda runs once per failed clone.

Secrets are managed in Secrets Manager: `web-session-signing-key` and `api-keys` have Terraform-managed initial versions (sensitive outputs/state, like GCP), and `turnstile-secret-key` is created empty for out-of-band rotation. To turn on Turnstile, add a version with `aws secretsmanager put-secret-value --secret-id echoforge/turnstile-secret-key --secret-string file://turnstile.txt` (a file keeps the key out of shell history); the API reads it on its next cold start, with no Terraform change. With `web_session_require_turnstile=true` (default), web sessions are refused until configured.

Key Terraform vars: `backend_api_image_tag` (required, immutable ECR tag), `api_lambda_timeout_seconds` (<= `clone_jobs_retry_seconds`), `api_lambda_memory_mb`, `api_trust_proxy_hops` (`2` in `terraform.tfvars` because CloudFront is in front; `1` for a direct Function URL), `voice_sample_max_bytes`, and web-session limit vars. Outputs: `api_function_url` (origin only; direct HTTP requests are rejected), `api_function_name`, `service_api_key` (sensitive), `api_secret_arns`, `web_bucket_name`, `web_distribution_id`, `web_distribution_domain_name`, `web_url` (use this as the API base URL for clients).

## Web app

The web build (`dist/apps/web`) is uploaded to `web_bucket_name`, a private S3
bucket that only the CloudFront distribution can read through Origin Access
Control. `web_url` is either the `*.cloudfront.net` domain or
`https://<web_custom_domain>`.

- The default behaviour serves `index.html` from S3 and is not cached. A
  CloudFront Function rewrites any path without a file extension to
  `/index.html`, so client routes work without a distribution-wide error
  response that would also rewrite API errors.
- `/assets/*` is cached for a year with an immutable `Cache-Control`, because
  Vite hashes those files.
- `/api/*` goes to the API Function URL with caching disabled and the
  `Managed-AllViewerExceptHostHeader` origin request policy, so the page and the
  API share one origin. CloudFront injects a secret `x-cloudfront-origin-verify`
  header; the API rejects HTTP requests missing it, so direct Function URL calls
  cannot spoof client IPs. Use the CloudFront/web URL for API-key clients.
- Response headers policies add HSTS, `X-Content-Type-Options: nosniff`,
  `X-Frame-Options: DENY` and `Referrer-Policy: strict-origin-when-cross-origin`
  to web responses, `Cache-Control: no-cache` for HTML, and `nosniff` plus
  `Cache-Control: no-store` for `/api/*`, matching `firebase.json`'s intent.

The release workflow builds the app, uploads assets, uploads HTML/unhashed
files, prunes assets older than the current or previous release, and
invalidates `/*`. It does not delete live assets before the new HTML is in
place. To upload only a site build:

```bash
BUCKET="$(terraform -chdir=infrastructure/aws output -raw web_bucket_name)"
DIST="$(terraform -chdir=infrastructure/aws output -raw web_distribution_id)"
OLD="$(mktemp)"
MANIFEST="assets-manifest.txt"
EXISTING="$(aws s3api list-objects-v2 --bucket "$BUCKET" --prefix "$MANIFEST" \
  --query "Contents[?Key=='$MANIFEST'].Key | [0]" --output text)"
if [ "$EXISTING" != "None" ]; then
  aws s3 cp "s3://$BUCKET/$MANIFEST" "$OLD"
else
  : > "$OLD"
fi
CUR="$(mktemp)"
find dist/apps/web/assets -type f | sed 's#^dist/apps/web/##' | sort -u > "$CUR"
aws s3 sync dist/apps/web/assets "s3://$BUCKET/assets" \
  --cache-control "public, max-age=31536000, immutable"
aws s3 sync dist/apps/web "s3://$BUCKET" --delete \
  --exclude "assets/*" --exclude "$MANIFEST" --cache-control "no-cache"
KEEP="$(mktemp)"
cat "$OLD" "$CUR" | sort -u > "$KEEP"
aws s3api list-objects-v2 --bucket "$BUCKET" --prefix "assets/" \
  --query 'Contents[].Key' --output text | tr '\t' '\n' | sed '/^$/d; /^None$/d' | sort -u |
  while IFS= read -r key; do
    [ -n "$key" ] || continue
    if ! grep -Fqx "$key" "$KEEP"; then
      aws s3 rm "s3://$BUCKET/$key"
    fi
  done
aws s3 cp "$CUR" "s3://$BUCKET/$MANIFEST" --cache-control "no-cache"
aws cloudfront create-invalidation --distribution-id "$DIST" --paths '/*'
```

### Custom domain

Leave `web_custom_domain` empty to use the CloudFront domain. To use your own:

1. Set `web_custom_domain = "app.example.com"`.
2. Either set `web_certificate_arn` to an **issued** ACM certificate in
   **us-east-1**, or set `web_hosted_zone_id` and let Terraform create and
   DNS-validate the certificate. The zone must hold the domain's DNS.
3. If `web_hosted_zone_id` is set, Terraform also creates the A and AAAA alias
   records. Otherwise, point a CNAME at
   `terraform output -raw web_distribution_domain_name`.

`web_price_class` defaults to `PriceClass_100` (North America and Europe); use
`PriceClass_200` or `PriceClass_All` for other regions.

## Teardown

```bash
cd infrastructure/aws
terraform destroy
```

This removes everything in the main root. The state bucket lives in
`bootstrap/` and remains, so the next apply recreates the stack with the same
backend. `bootstrap` has `prevent_destroy = true`; if you really want to remove
the bucket, delete that guard and run `terraform destroy` there too.

If the old starter configuration was ever applied, destroy it from the old
checkout **before** switching to this backend. The old state is local; the new
configuration cannot see the default-VPC service or its `0.0.0.0/0:3000`
security group. The old files no longer exist on `main`.

## Network notes

- There is no NAT gateway. Public subnets map public IPs, which is what makes
  ECR, SQS and CloudWatch reachable without one. Assign public IPs to tasks
  that need them.
- Security groups for clone workers have no ingress. The queue and internal
  API calls start work; nothing connects in.
- S3 and DynamoDB use gateway endpoints. Interface endpoints are not created:
  with no NAT gateway they would add hourly cost without removing a data
  transfer charge.
