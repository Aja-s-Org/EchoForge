# API Lambda (#78). Runs the NestJS backend as a single Lambda function behind a
# Function URL: HTTP requests, SQS clone-jobs/job-events, and the EventBridge
# sweep all invoke the same function (apps/backend-api/src/lambda.ts).
locals {
  # How often a clone worker beats (ecs.tf, gpu.tf). The API reads the same
  # value and derives the per-part heartbeat timeout from it (2.5 beats, #132).
  voice_job_heartbeat_seconds = 30

  api_env = {
    CLOUD_PROVIDER                          = "aws"
    JOB_STORE                               = "dynamodb"
    DYNAMODB_TABLE                          = aws_dynamodb_table.voice_jobs.name
    DYNAMODB_WEB_SESSIONS_TABLE             = aws_dynamodb_table.web_sessions.name
    ECHOFORGE_SAMPLES_BUCKET                = aws_s3_bucket.samples.id
    CLONE_JOBS_QUEUE_URL                    = aws_sqs_queue.clone_jobs.url
    JOB_EVENTS_QUEUE_URL                    = aws_sqs_queue.job_events.url
    VOICE_JOB_LAUNCHER                      = "ecs"
    ECS_CLUSTER                             = aws_ecs_cluster.this.name
    VOICE_CLONE_ECS_TASK_DEFINITION         = aws_ecs_task_definition.voice_inference_cpu.arn
    VOICE_CLONE_ECS_CONTAINER_NAME          = "voice-inference"
    ECS_SUBNETS                             = join(",", aws_subnet.public[*].id)
    ECS_SECURITY_GROUPS                     = aws_security_group.worker.id
    VOICE_SAMPLE_MAX_BYTES                  = tostring(var.voice_sample_max_bytes)
    TRUST_PROXY_HOPS                        = tostring(var.api_trust_proxy_hops)
    WEB_SESSION_TTL_SECONDS                 = tostring(var.web_session_ttl_seconds)
    WEB_SESSION_REFRESH_GRACE_SECONDS       = tostring(var.web_session_refresh_grace_seconds)
    WEB_SESSION_MAX_AGE_SECONDS             = tostring(var.web_session_max_age_seconds)
    WEB_SESSION_MAX_ACTIVE_JOBS             = tostring(var.web_session_max_active_jobs)
    WEB_SESSION_MAX_CLONES_PER_HOUR         = tostring(var.web_session_max_clones_per_hour)
    WEB_SESSION_MAX_CREATES_PER_IP_PER_HOUR = tostring(var.web_session_max_creates_per_ip_per_hour)
    WEB_SESSION_REQUIRE_TURNSTILE           = tostring(var.web_session_require_turnstile)
    VOICE_CLONE_STARTUP_SECONDS             = tostring(var.voice_clone_startup_seconds)
    VOICE_CLONE_SECONDS_PER_CHAR            = tostring(var.voice_clone_seconds_per_char)
    # Voice enhancement (#162): estimates, the longest recording and the price.
    VOICE_ENHANCE_STARTUP_SECONDS            = tostring(var.voice_enhance_startup_seconds)
    VOICE_ENHANCE_DENOISE_SECONDS_PER_SECOND = tostring(var.voice_enhance_denoise_seconds_per_second)
    VOICE_ENHANCE_MAX_PROCESSING_SECONDS     = tostring(var.voice_enhance_max_processing_seconds)
    VOICE_ENHANCE_DENOISE_CREDIT_RATE        = tostring(var.voice_enhance_denoise_credit_rate)
    # remove_music (#169).
    VOICE_ENHANCE_REMOVE_MUSIC_SECONDS_PER_SECOND       = tostring(var.voice_enhance_remove_music_seconds_per_second)
    VOICE_ENHANCE_REMOVE_MUSIC_MAX_PROCESSING_SECONDS   = tostring(var.voice_enhance_remove_music_max_processing_seconds)
    VOICE_ENHANCE_REMOVE_MUSIC_CREDIT_RATE              = tostring(var.voice_enhance_remove_music_credit_rate)
    VOICE_ENHANCE_STRONG_DENOISE_SECONDS_PER_SECOND     = tostring(var.voice_enhance_strong_denoise_seconds_per_second)
    VOICE_ENHANCE_STRONG_DENOISE_MAX_PROCESSING_SECONDS = tostring(var.voice_enhance_strong_denoise_max_processing_seconds)
    VOICE_ENHANCE_STRONG_DENOISE_CREDIT_RATE            = tostring(var.voice_enhance_strong_denoise_credit_rate)
    VOICE_ENHANCE_RESTORE_SECONDS_PER_SECOND            = tostring(var.voice_enhance_restore_seconds_per_second)
    VOICE_ENHANCE_RESTORE_MAX_PROCESSING_SECONDS        = tostring(var.voice_enhance_restore_max_processing_seconds)
    VOICE_ENHANCE_RESTORE_CREDIT_RATE                   = tostring(var.voice_enhance_restore_credit_rate)
    # #132: the jobs table stream (job_failures mapping below) triggers
    # failure cleanup, and the "clone finished" emails (#120, notify.tf), so
    # the API's own terminal writes don't run either inline.
    JOB_FAILURE_CLEANUP         = "stream"
    VOICE_JOB_HEARTBEAT_SECONDS = tostring(local.voice_job_heartbeat_seconds)
    # Accounts (#114).
    COGNITO_USER_POOL_ID = aws_cognito_user_pool.accounts.id
    COGNITO_CLIENT_ID    = aws_cognito_user_pool_client.web.id
  }
}

resource "random_password" "web_session_signing_key" {
  length  = 64
  special = false
}

resource "random_password" "service_api_key" {
  length  = 40
  special = false
}

locals {
  generated_service_api_key = "sk_${random_password.service_api_key.result}"
}

resource "aws_secretsmanager_secret" "web_session_signing_key" {
  name                    = "${var.app_name}/web-session-signing-key"
  description             = "WEB_SESSION_SIGNING_KEY for the EchoForge API Lambda"
  recovery_window_in_days = 7

  tags = { Name = "${var.app_name}-web-session-signing-key" }
}

resource "aws_secretsmanager_secret_version" "web_session_signing_key" {
  secret_id     = aws_secretsmanager_secret.web_session_signing_key.id
  secret_string = random_password.web_session_signing_key.result
}

resource "aws_secretsmanager_secret" "api_keys" {
  name                    = "${var.app_name}/api-keys"
  description             = "ECHOFORGE_API_KEYS for the EchoForge API Lambda (comma-separated)"
  recovery_window_in_days = 7

  tags = { Name = "${var.app_name}-api-keys" }
}

resource "aws_secretsmanager_secret_version" "api_keys" {
  secret_id     = aws_secretsmanager_secret.api_keys.id
  secret_string = local.generated_service_api_key
}

# Turnstile secret value is set out-of-band (Terraform never overwrites it).
resource "aws_secretsmanager_secret" "turnstile_secret_key" {
  name                    = "${var.app_name}/turnstile-secret-key"
  description             = "TURNSTILE_SECRET_KEY for the EchoForge API Lambda"
  recovery_window_in_days = 7

  tags = { Name = "${var.app_name}-turnstile-secret-key" }
}

data "aws_iam_policy_document" "api_lambda_assume_role" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "api_lambda" {
  name                 = "${var.app_name}-api-lambda"
  description          = "Execution role for the EchoForge API Lambda"
  assume_role_policy   = data.aws_iam_policy_document.api_lambda_assume_role.json
  permissions_boundary = aws_iam_policy.permissions_boundary.arn

  tags = { Name = "${var.app_name}-api-lambda" }
}

data "aws_iam_policy_document" "api_lambda_logs" {
  statement {
    sid = "WriteApiLambdaLogs"
    actions = [
      "logs:CreateLogStream",
      "logs:PutLogEvents",
    ]
    resources = [
      "${aws_cloudwatch_log_group.api_lambda.arn}:*",
    ]
  }
}

resource "aws_iam_policy" "api_lambda_logs" {
  name        = "${var.app_name}-api-lambda-logs"
  description = "EchoForge API Lambda: write CloudWatch logs"
  policy      = data.aws_iam_policy_document.api_lambda_logs.json

  tags = { Name = "${var.app_name}-api-lambda-logs" }
}

resource "aws_iam_role_policy_attachment" "api_lambda_logs" {
  role       = aws_iam_role.api_lambda.name
  policy_arn = aws_iam_policy.api_lambda_logs.arn
}

resource "aws_iam_role_policy_attachment" "api_lambda_storage" {
  role       = aws_iam_role.api_lambda.name
  policy_arn = aws_iam_policy.storage_api.arn
}

resource "aws_iam_role_policy_attachment" "api_lambda_dynamodb" {
  role       = aws_iam_role.api_lambda.name
  policy_arn = aws_iam_policy.dynamodb_api.arn
}

resource "aws_iam_role_policy_attachment" "api_lambda_queue" {
  role       = aws_iam_role.api_lambda.name
  policy_arn = aws_iam_policy.queue_api.arn
}

resource "aws_iam_role_policy_attachment" "api_lambda_ecs" {
  role       = aws_iam_role.api_lambda.name
  policy_arn = aws_iam_policy.ecs_api.arn
}

data "aws_iam_policy_document" "api_lambda_secrets" {
  statement {
    sid = "ReadApiSecrets"
    actions = [
      "secretsmanager:GetSecretValue",
      "secretsmanager:DescribeSecret",
    ]
    resources = [
      aws_secretsmanager_secret.web_session_signing_key.arn,
      aws_secretsmanager_secret.api_keys.arn,
      aws_secretsmanager_secret.turnstile_secret_key.arn,
    ]
  }
}

resource "aws_iam_role_policy" "api_lambda_secrets" {
  name   = "read-api-secrets"
  role   = aws_iam_role.api_lambda.id
  policy = data.aws_iam_policy_document.api_lambda_secrets.json
}

resource "aws_cloudwatch_log_group" "api_lambda" {
  name              = "/aws/lambda/${local.api_function_name}"
  retention_in_days = var.log_retention_days

  tags = { Name = "/aws/lambda/${local.api_function_name}" }
}

resource "aws_lambda_function" "api" {
  function_name = local.api_function_name
  role          = aws_iam_role.api_lambda.arn
  package_type  = "Image"
  image_uri     = "${aws_ecr_repository.images["backend-api"].repository_url}:${var.backend_api_image_tag}"
  timeout       = var.api_lambda_timeout_seconds
  memory_size   = var.api_lambda_memory_mb
  # Graviton: about 20% cheaper per GB-second than x86. The release workflow
  # builds the backend-api image for arm64 only.
  architectures = ["arm64"]

  environment {
    variables = merge(local.api_env, local.api_gpu_env, local.notify_env, {
      WEB_SESSION_SIGNING_KEY_SECRET_ARN = aws_secretsmanager_secret.web_session_signing_key.arn
      ECHOFORGE_API_KEYS_SECRET_ARN      = aws_secretsmanager_secret.api_keys.arn
      TURNSTILE_SECRET_KEY_SECRET_ARN    = aws_secretsmanager_secret.turnstile_secret_key.arn
      CLOUDFRONT_ORIGIN_VERIFY           = random_password.cloudfront_origin_secret.result
      # Like the CloudFront header above, a plain (KMS-encrypted) variable
      # rather than a Secrets Manager secret, which would cost a monthly fee.
      # It lets the API, and only the API, call Cognito's sign-up and log-in
      # operations (#114).
      COGNITO_CLIENT_SECRET = aws_cognito_user_pool_client.web.client_secret
    })
  }

  depends_on = [
    aws_ecs_cluster_capacity_providers.this,
    aws_cloudwatch_log_group.api_lambda,
    aws_iam_role_policy_attachment.api_lambda_logs,
    aws_iam_role_policy_attachment.api_lambda_storage,
    aws_iam_role_policy_attachment.api_lambda_dynamodb,
    aws_iam_role_policy_attachment.api_lambda_queue,
    aws_iam_role_policy_attachment.api_lambda_ecs,
    aws_iam_role_policy.api_lambda_secrets,
  ]

  tags = { Name = local.api_function_name }
}

resource "aws_lambda_function_url" "api" {
  function_name      = aws_lambda_function.api.function_name
  authorization_type = "NONE"

  # /api/* is served through CloudFront on the page's own origin (#79), so
  # same-origin browser calls need no CORS entry here. Adding the distribution
  # domain would make the Function URL depend on the distribution, which already
  # depends on the Function URL.
  cors {
    allow_credentials = false
    allow_headers     = ["*"]
    allow_methods     = ["*"]
    allow_origins     = var.cors_origins
    max_age           = 86400
  }
}

resource "aws_lambda_permission" "function_url_public" {
  statement_id           = "FunctionURLAllowPublicAccess"
  action                 = "lambda:InvokeFunctionUrl"
  function_name          = aws_lambda_function.api.function_name
  principal              = "*"
  function_url_auth_type = "NONE"
}

resource "aws_lambda_permission" "function_url_invoke" {
  statement_id             = "FunctionURLAllowInvoke"
  action                   = "lambda:InvokeFunction"
  function_name            = aws_lambda_function.api.function_name
  principal                = "*"
  invoked_via_function_url = true
}

resource "aws_lambda_event_source_mapping" "clone_jobs" {
  event_source_arn                   = aws_sqs_queue.clone_jobs.arn
  function_name                      = aws_lambda_function.api.arn
  batch_size                         = 10
  function_response_types            = ["ReportBatchItemFailures"]
  maximum_batching_window_in_seconds = 0
}

resource "aws_lambda_event_source_mapping" "job_events" {
  event_source_arn        = aws_sqs_queue.job_events.arn
  function_name           = aws_lambda_function.api.arn
  batch_size              = 10
  function_response_types = ["ReportBatchItemFailures"]
}

# Event-driven work when a job finishes (#132, #120). The filters (any one
# may match) pass only MODIFY records that move a job item's status
#   - to `failed` from anything else: failure cleanup, then the email;
#   - to `completed` from anything else, on a job with an ownerSub (a
#     signed-in user's clone): the email only.
# So the Lambda runs once per finished job (plus retries) and never for
# progress writes or anonymous completions, and filtered-out records are not
# billed. The handler (job-terminal-stream.ts) repeats the test. Cleanup stops
# the job's ECS tasks, deletes voice_results/<job>-* and frees a slot a
# worker's own fallback write left behind; the notifier (#120) emails the
# owner of a long clone once, guarded by a conditional `notifiedAt` claim on
# the job. Both are idempotent, so retries and a bisected batch are harmless.
#
# The resource keeps its #132 name: renaming it would replace the mapping,
# and a new mapping starting at LATEST could miss records in between.
resource "aws_lambda_event_source_mapping" "job_failures" {
  event_source_arn                   = aws_dynamodb_table.voice_jobs.stream_arn
  function_name                      = aws_lambda_function.api.arn
  starting_position                  = "LATEST"
  batch_size                         = 5
  maximum_batching_window_in_seconds = 0
  bisect_batch_on_function_error     = true
  maximum_retry_attempts             = 3
  maximum_record_age_in_seconds      = 3600
  function_response_types            = ["ReportBatchItemFailures"]

  filter_criteria {
    filter {
      pattern = jsonencode({
        eventName = ["MODIFY"]
        dynamodb = {
          NewImage = { status = { S = ["failed"] } }
          OldImage = { status = { S = [{ "anything-but" = ["failed"] }] } }
        }
      })
    }

    filter {
      pattern = jsonencode({
        eventName = ["MODIFY"]
        dynamodb = {
          NewImage = {
            status   = { S = ["completed"] }
            ownerSub = { S = [{ exists = true }] }
          }
          OldImage = { status = { S = [{ "anything-but" = ["completed"] }] } }
        }
      })
    }
  }

  depends_on = [aws_iam_role_policy_attachment.api_lambda_dynamodb]
}
