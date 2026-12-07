# DynamoDB job store (#74): one table per entity, on-demand billing. These are
# the AWS equivalent of the Firestore `voice-jobs` and `web-sessions`
# collections. The API and the worker both select them with JOB_STORE=dynamodb.
resource "aws_dynamodb_table" "voice_jobs" {
  name         = "${var.app_name}-voice-jobs"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "id"

  attribute {
    name = "id"
    type = "S"
  }

  attribute {
    name = "status"
    type = "S"
  }

  attribute {
    name = "webSessionId"
    type = "S"
  }

  attribute {
    name = "_heartbeatAtEpoch"
    type = "N"
  }

  attribute {
    name = "_leaseUntilEpoch"
    type = "N"
  }

  attribute {
    name = "_queuedAtEpoch"
    type = "N"
  }

  # Clone history (#118). Only jobs a logged-in account started carry
  # ownerSub, so the index below is sparse: anonymous and API-key jobs never
  # enter it. createdAt is the job's ISO-8601 creation time, which sorts
  # correctly as a string.
  attribute {
    name = "ownerSub"
    type = "S"
  }

  attribute {
    name = "createdAt"
    type = "S"
  }

  global_secondary_index {
    name            = "status-index"
    hash_key        = "status"
    projection_type = "ALL"
  }

  global_secondary_index {
    name            = "webSessionId-index"
    hash_key        = "webSessionId"
    projection_type = "ALL"
  }

  global_secondary_index {
    name            = "status-heartbeat-index"
    hash_key        = "status"
    range_key       = "_heartbeatAtEpoch"
    projection_type = "ALL"
  }

  global_secondary_index {
    name            = "status-lease-index"
    hash_key        = "status"
    range_key       = "_leaseUntilEpoch"
    projection_type = "ALL"
  }

  global_secondary_index {
    name            = "status-queued-index"
    hash_key        = "status"
    range_key       = "_queuedAtEpoch"
    projection_type = "ALL"
  }

  # GET /voice/history: one account's jobs, newest first (Query with
  # ScanIndexForward = false). Adding a GSI is an in-place UpdateTable on this
  # on-demand table, not a replacement; DynamoDB backfills it from existing
  # items, of which only owned jobs qualify. ALL keeps the projection in step
  # with new job fields (changing a projection later means rebuilding the
  # index); owned records are a few hundred bytes to a few KB each.
  global_secondary_index {
    name            = "ownerSub-createdAt-index"
    hash_key        = "ownerSub"
    range_key       = "createdAt"
    projection_type = "ALL"
  }

  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }

  # Event-driven failure cleanup (#132): every write that moves a job to
  # `failed` (the API's event handler or sweep, or a worker's own fallback
  # write) lands on this stream, and the API Lambda's filtered event source
  # mapping in lambda.tf stops the job's tasks and deletes its files. Turning
  # a stream on is an in-place UpdateTable (StreamSpecification), not a
  # replacement; the stream itself costs nothing, and the Lambda's reads of
  # it are free.
  stream_enabled   = true
  stream_view_type = "NEW_AND_OLD_IMAGES"

  point_in_time_recovery {
    enabled = true
  }

  tags = {
    Name = "${var.app_name}-voice-jobs"
  }
}

resource "aws_dynamodb_table" "web_sessions" {
  name         = "${var.app_name}-web-sessions"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "sessionId"

  attribute {
    name = "sessionId"
    type = "S"
  }

  attribute {
    name = "clientIp"
    type = "S"
  }

  global_secondary_index {
    name            = "clientIp-index"
    hash_key        = "clientIp"
    projection_type = "ALL"
  }

  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }

  point_in_time_recovery {
    enabled = true
  }

  tags = {
    Name = "${var.app_name}-web-sessions"
  }
}

# DynamoDB job store access (#74). The API owns dispatch, web-session limits,
# and event application; the worker claims jobs, reports progress, and writes a
# terminal fallback status when event publishing fails.
data "aws_iam_policy_document" "dynamodb_api" {
  statement {
    sid = "JobsTable"
    actions = [
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:DeleteItem",
      "dynamodb:Query",
      "dynamodb:Scan",
      "dynamodb:BatchGetItem",
      "dynamodb:TransactWriteItems",
      # Authorized separately from TransactWriteItems: a signed-in clone's
      # transaction checks the owner's disabled marker (#117, #155).
      "dynamodb:ConditionCheckItem",
    ]
    resources = [
      aws_dynamodb_table.voice_jobs.arn,
      "${aws_dynamodb_table.voice_jobs.arn}/index/*",
    ]
  }

  # The jobs table stream's event source mapping polls with the API role
  # (#132). ListStreams has no resource scope.
  statement {
    sid = "JobsTableStream"
    actions = [
      "dynamodb:DescribeStream",
      "dynamodb:GetRecords",
      "dynamodb:GetShardIterator",
    ]
    resources = [aws_dynamodb_table.voice_jobs.stream_arn]
  }

  statement {
    sid       = "ListStreams"
    actions   = ["dynamodb:ListStreams"]
    resources = ["*"]
  }

  statement {
    sid = "WebSessionsTable"
    actions = [
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:DeleteItem",
      "dynamodb:Query",
      "dynamodb:Scan",
      "dynamodb:TransactWriteItems",
    ]
    resources = [
      aws_dynamodb_table.web_sessions.arn,
      "${aws_dynamodb_table.web_sessions.arn}/index/*",
    ]
  }
}

data "aws_iam_policy_document" "dynamodb_worker" {
  statement {
    sid = "JobsTable"
    actions = [
      "dynamodb:GetItem",
      "dynamodb:PutItem",
      "dynamodb:UpdateItem",
      "dynamodb:DeleteItem",
      "dynamodb:TransactWriteItems",
    ]
    resources = [aws_dynamodb_table.voice_jobs.arn]
  }
}

resource "aws_iam_policy" "dynamodb_api" {
  name        = "${var.app_name}-dynamodb-api"
  description = "EchoForge API access to the DynamoDB job and session tables"
  policy      = data.aws_iam_policy_document.dynamodb_api.json
}

resource "aws_iam_policy" "dynamodb_worker" {
  name        = "${var.app_name}-dynamodb-worker"
  description = "EchoForge worker access to the DynamoDB jobs table"
  policy      = data.aws_iam_policy_document.dynamodb_worker.json
}
