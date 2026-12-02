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

  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }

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
      "dynamodb:TransactWriteItems",
    ]
    resources = [
      aws_dynamodb_table.voice_jobs.arn,
      "${aws_dynamodb_table.voice_jobs.arn}/index/*",
    ]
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
