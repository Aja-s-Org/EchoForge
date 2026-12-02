# Job queues and the sweep schedule (#75), the SQS and EventBridge counterparts
# of the clone-jobs and job-events Pub/Sub topics and the Cloud Scheduler sweep
# in infrastructure/gcp.
#
# - clone-jobs (standard): the API sends { jobId } when a job is created. The
#   API's Lambda (#78) consumes it through an event source mapping; a job at
#   the concurrency cap is reported as a batch item failure and comes back
#   after the visibility timeout, which is the retry delay.
# - job-events (FIFO): the clone worker sends progress events with
#   MessageGroupId = jobId, so each job's events arrive in order.
# - The sweep schedule invokes the same Lambda every minute with
#   { "task": "sweep" } to republish lost messages, requeue expired leases and
#   fail stale jobs.
#
# Nothing here is reachable from the internet: SQS and the scheduler invoke the
# Lambda directly, and the API hides its /internal HTTP routes on AWS.

locals {
  # Created by #78. Known in advance so the scheduler role and schedule can
  # name it before it exists.
  api_function_name = "${var.app_name}-api"
  api_function_arn  = "arn:${data.aws_partition.current.partition}:lambda:${var.aws_region}:${data.aws_caller_identity.current.account_id}:function:${local.api_function_name}"

  # Jobs and their results expire after a day (#74, #77); older messages are
  # useless.
  queue_retention_seconds = 86400
  dlq_retention_seconds   = 4 * 86400

  job_queues = {
    clone_jobs = aws_sqs_queue.clone_jobs
    job_events = aws_sqs_queue.job_events
    clone_dlq  = aws_sqs_queue.clone_jobs_dlq
    events_dlq = aws_sqs_queue.job_events_dlq
  }
}

resource "aws_sqs_queue" "clone_jobs_dlq" {
  name                      = "${var.app_name}-clone-jobs-dlq"
  message_retention_seconds = local.dlq_retention_seconds
  sqs_managed_sse_enabled   = true
}

resource "aws_sqs_queue" "clone_jobs" {
  name                       = "${var.app_name}-clone-jobs"
  visibility_timeout_seconds = var.clone_jobs_retry_seconds
  message_retention_seconds  = local.queue_retention_seconds
  receive_wait_time_seconds  = 20
  sqs_managed_sse_enabled    = true

  # A job can wait at the cap for clone_jobs_retry_seconds x clone_jobs_max_receives
  # before its message is dead-lettered. The sweep republishes any job still
  # queued 30 minutes after its last publish, so a dead-lettered job is not
  # lost.
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.clone_jobs_dlq.arn
    maxReceiveCount     = var.clone_jobs_max_receives
  })
}

resource "aws_sqs_queue" "job_events_dlq" {
  name                      = "${var.app_name}-job-events-dlq.fifo"
  fifo_queue                = true
  message_retention_seconds = local.dlq_retention_seconds
  sqs_managed_sse_enabled   = true
}

resource "aws_sqs_queue" "job_events" {
  name       = "${var.app_name}-job-events.fifo"
  fifo_queue = true

  # The worker sets MessageDeduplicationId from (jobId, execution, part, seq),
  # so a retried send within five minutes is dropped. High-throughput mode
  # orders and deduplicates per job instead of per queue.
  content_based_deduplication = false
  deduplication_scope         = "messageGroup"
  fifo_throughput_limit       = "perMessageGroupId"

  visibility_timeout_seconds = 60
  message_retention_seconds  = local.queue_retention_seconds
  receive_wait_time_seconds  = 20
  sqs_managed_sse_enabled    = true

  # An event that keeps failing blocks its job's group, so move it aside after
  # a few tries. The sweep fails a job whose heartbeat stops.
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.job_events_dlq.arn
    maxReceiveCount     = 5
  })
}

resource "aws_sqs_queue_redrive_allow_policy" "dlq" {
  for_each = {
    clone_dlq  = { dlq = aws_sqs_queue.clone_jobs_dlq, source = aws_sqs_queue.clone_jobs }
    events_dlq = { dlq = aws_sqs_queue.job_events_dlq, source = aws_sqs_queue.job_events }
  }

  queue_url = each.value.dlq.id
  redrive_allow_policy = jsonencode({
    redrivePermission = "byQueue"
    sourceQueueArns   = [each.value.source.arn]
  })
}

data "aws_iam_policy_document" "queue_tls_only" {
  for_each = local.job_queues

  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["sqs:*"]
    resources = [each.value.arn]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_sqs_queue_policy" "job_queues" {
  for_each  = local.job_queues
  queue_url = each.value.id
  policy    = data.aws_iam_policy_document.queue_tls_only[each.key].json
}

# Least-privilege access for the API (#78) and clone worker (#76) roles, like
# the storage policies in storage.tf.
data "aws_iam_policy_document" "queue_api" {
  statement {
    sid       = "PublishCloneJobs"
    actions   = ["sqs:SendMessage"]
    resources = [aws_sqs_queue.clone_jobs.arn]
  }

  # What a Lambda SQS event source mapping needs from the function's role.
  statement {
    sid = "ConsumeJobQueues"
    actions = [
      "sqs:ReceiveMessage",
      "sqs:DeleteMessage",
      "sqs:ChangeMessageVisibility",
      "sqs:GetQueueAttributes",
    ]
    resources = [aws_sqs_queue.clone_jobs.arn, aws_sqs_queue.job_events.arn]
  }
}

data "aws_iam_policy_document" "queue_worker" {
  statement {
    sid       = "PublishJobEvents"
    actions   = ["sqs:SendMessage"]
    resources = [aws_sqs_queue.job_events.arn]
  }
}

resource "aws_iam_policy" "queue_api" {
  name        = "${var.app_name}-queue-api"
  description = "EchoForge API: publish clone jobs, consume clone jobs and job events"
  policy      = data.aws_iam_policy_document.queue_api.json
}

resource "aws_iam_policy" "queue_worker" {
  name        = "${var.app_name}-queue-worker"
  description = "EchoForge clone worker: publish job events"
  policy      = data.aws_iam_policy_document.queue_worker.json
}

# Sweep schedule. EventBridge Scheduler assumes this role to invoke the API
# Lambda; the role carries the deploy workflow's permissions boundary like every
# role this stack creates.
data "aws_iam_policy_document" "sweep_scheduler_trust" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["scheduler.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
  }
}

resource "aws_iam_role" "sweep_scheduler" {
  name                 = "${var.app_name}-sweep-scheduler"
  assume_role_policy   = data.aws_iam_policy_document.sweep_scheduler_trust.json
  permissions_boundary = aws_iam_policy.permissions_boundary.arn
}

data "aws_iam_policy_document" "sweep_scheduler" {
  statement {
    sid       = "InvokeApiFunction"
    actions   = ["lambda:InvokeFunction"]
    resources = [local.api_function_arn, "${local.api_function_arn}:*"]
  }
}

resource "aws_iam_role_policy" "sweep_scheduler" {
  name   = "invoke-api"
  role   = aws_iam_role.sweep_scheduler.id
  policy = data.aws_iam_policy_document.sweep_scheduler.json
}

resource "aws_scheduler_schedule" "sweep" {
  name                = "${var.app_name}-job-sweep"
  schedule_expression = "rate(1 minute)"

  # The function arrives with #78, which turns this on.
  state = var.sweep_schedule_enabled ? "ENABLED" : "DISABLED"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = local.api_function_arn
    role_arn = aws_iam_role.sweep_scheduler.arn
    input    = jsonencode({ task = "sweep" })

    # The next run is a minute away; don't pile retries on top of it.
    retry_policy {
      maximum_retry_attempts       = 0
      maximum_event_age_in_seconds = 60
    }
  }
}
