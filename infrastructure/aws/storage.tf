# Samples and models buckets (#77), the S3 counterparts of
# google_storage_bucket.samples and .models in infrastructure/gcp.
#
# Clients upload samples straight to the samples bucket with a presigned POST
# whose policy enforces content-length-range (S3 cannot enforce a size on a
# presigned PUT), and download results with a 15-minute presigned GET. The API
# only signs; see packages/storage-utils.

locals {
  # models.json names the prefix the pinned files are staged under, as on GCP.
  model_prefix     = trim(jsondecode(file("${path.module}/../../apps/voice-inference/models.json")).bucketPrefix, "/")
  model_bucket_uri = "s3://${aws_s3_bucket.models.id}/${local.model_prefix}"
  # Workers may read every staged version (models/v1, models/v2, ...), not
  # just the current one (#121). An apply that moves to a new prefix replaces
  # this policy at once, while tasks still running the old image, or starting
  # from its task definition, copy from the old prefix; a rollback is the same
  # in reverse. The bucket holds nothing but staged models.
  model_root = split("/", local.model_prefix)[0]

  # Everything in the samples bucket is short-lived: uploads/ (presigned
  # uploads), voice_samples/ (the small multipart convenience route) and
  # voice_results/ (generated audio and split-clone parts).
  storage_buckets = {
    samples = aws_s3_bucket.samples
    models  = aws_s3_bucket.models
  }
}

resource "aws_s3_bucket" "samples" {
  bucket_prefix = "${var.app_name}-samples-"

  # Nothing in it lives longer than a day, so teardown may empty it.
  force_destroy = true

  tags = {
    Name = "${var.app_name}-samples"
  }
}

resource "aws_s3_bucket" "models" {
  bucket_prefix = "${var.app_name}-models-"

  # The ~3 GB of model files can be staged again from Hugging Face at any time
  # (nx run voice-inference:stage-models), so teardown may empty this too.
  force_destroy = true

  tags = {
    Name = "${var.app_name}-models"
  }
}

resource "aws_s3_bucket_ownership_controls" "storage" {
  for_each = local.storage_buckets
  bucket   = each.value.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_public_access_block" "storage" {
  for_each = local.storage_buckets
  bucket   = each.value.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "storage" {
  for_each = local.storage_buckets
  bucket   = each.value.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
    bucket_key_enabled = true
  }
}

data "aws_iam_policy_document" "storage_tls_only" {
  for_each = local.storage_buckets

  statement {
    sid     = "DenyInsecureTransport"
    effect  = "Deny"
    actions = ["s3:*"]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    resources = [each.value.arn, "${each.value.arn}/*"]

    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "storage" {
  for_each = local.storage_buckets
  bucket   = each.value.id
  policy   = data.aws_iam_policy_document.storage_tls_only[each.key].json

  depends_on = [aws_s3_bucket_public_access_block.storage]
}

# The 24-hour rule (#77): samples and results expire a day after they're
# written, like the GCP bucket's age = 1 rule. S3 runs lifecycle rules
# asynchronously, so an object can outlive its expiry by up to about a day;
# the job's own TTL (#74) is what makes expired results unreachable.
resource "aws_s3_bucket_lifecycle_configuration" "samples" {
  bucket = aws_s3_bucket.samples.id

  rule {
    id     = "expire-after-1-day"
    status = "Enabled"

    filter {}

    expiration {
      days = 1
    }

    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "models" {
  bucket = aws_s3_bucket.models.id

  rule {
    id     = "abort-incomplete-uploads"
    status = "Enabled"

    filter {}

    abort_incomplete_multipart_upload {
      days_after_initiation = 7
    }
  }
}

# Browsers upload with a multipart POST form and download results with a plain
# GET, both straight to the bucket. The CloudFront domain (and any custom web
# domain) is the page's origin, so add it to cors_origins (#79).
resource "aws_s3_bucket_cors_configuration" "samples" {
  bucket = aws_s3_bucket.samples.id

  cors_rule {
    allowed_origins = distinct(concat(var.cors_origins, local.web_viewer_origins))
    allowed_methods = ["POST", "GET"]
    allowed_headers = ["Content-Type"]
    max_age_seconds = 3600
  }
}

# Least-privilege access for the API (#78) and the clone worker (#76), as
# managed policies those issues attach to their task and function roles. The
# deploy role may attach echoforge-* policies (ci.tf).
data "aws_iam_policy_document" "storage_api" {
  # Signing a presigned POST needs PutObject on the key being signed; the
  # multipart convenience route writes voice_samples/ itself.
  statement {
    sid     = "WriteSamples"
    actions = ["s3:PutObject"]
    resources = [
      "${aws_s3_bucket.samples.arn}/uploads/*",
      "${aws_s3_bucket.samples.arn}/voice_samples/*",
    ]
  }

  # HeadObject before queuing, and signing result downloads.
  statement {
    sid       = "ReadSamplesAndResults"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.samples.arn}/*"]
  }

  # Without ListBucket, HeadObject on a missing key returns 403 instead of 404,
  # and the API would report a server error instead of "sample not found".
  statement {
    sid       = "ListSamples"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.samples.arn]
  }

  # Deleting a clone from the history (#118) removes its result and part files,
  # which the worker writes as voice_results/<job>-<time>.wav and
  # voice_results/<job>-part<i>.wav. Uploaded samples are left to the lifecycle.
  statement {
    sid       = "DeleteResults"
    actions   = ["s3:DeleteObject"]
    resources = ["${aws_s3_bucket.samples.arn}/voice_results/*"]
  }
}

data "aws_iam_policy_document" "storage_worker" {
  statement {
    sid       = "ReadSamplesAndParts"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.samples.arn}/*"]
  }

  statement {
    sid       = "WriteResults"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.samples.arn}/voice_results/*"]
  }

  # #132: a worker that finds its job failed right after an upload deletes the
  # object it just wrote, so a late upload can't outlive the API's cleanup.
  statement {
    sid       = "DeleteOwnLateResults"
    actions   = ["s3:DeleteObject"]
    resources = ["${aws_s3_bucket.samples.arn}/voice_results/*"]
  }

  statement {
    sid       = "ReadModels"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.models.arn}/${local.model_root}/*"]
  }

  statement {
    sid       = "ListModels"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.models.arn]

    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["${local.model_root}/*"]
    }
  }
}

resource "aws_iam_policy" "storage_api" {
  name        = "${var.app_name}-storage-api"
  description = "EchoForge API access to the samples bucket"
  policy      = data.aws_iam_policy_document.storage_api.json
}

resource "aws_iam_policy" "storage_worker" {
  name        = "${var.app_name}-storage-worker"
  description = "EchoForge clone worker access to the samples and models buckets"
  policy      = data.aws_iam_policy_document.storage_worker.json
}
