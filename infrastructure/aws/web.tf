# Web app hosting (#79), the AWS counterpart of Firebase Hosting on GCP.
#
# The static build in dist/apps/web goes into a private bucket that only
# CloudFront can read, through Origin Access Control. CloudFront serves the
# site and forwards /api/* to the API Function URL, so the page and the API
# share one origin and browser API calls need no CORS. /api/* is never cached;
# hashed Vite assets are cached for a year; everything else (index.html) is
# fetched from S3 on every request.

locals {
  web_domain = trimspace(var.web_custom_domain)

  # A custom domain needs a validated ACM certificate in us-east-1. Use the
  # one the operator supplied, or create and validate one in the Route53 zone
  # they named.
  web_create_certificate = local.web_domain != "" && trimspace(var.web_certificate_arn) == ""
  web_aliases            = local.web_domain == "" ? [] : [local.web_domain]
  web_certificate_arn = (
    local.web_domain == "" ? null :
    trimspace(var.web_certificate_arn) != "" ? trimspace(var.web_certificate_arn) :
    one(aws_acm_certificate_validation.web[*].certificate_arn)
  )

  # aws_lambda_function_url.api.function_url is a full https://host/ URL;
  # CloudFront's custom origin wants only the host name.
  api_origin_domain = trimprefix(trimsuffix(aws_lambda_function_url.api.function_url, "/"), "https://")

  # Browser origins that reach the site. The samples bucket must allow both the
  # CloudFront domain and any custom aliases, because uploads go straight to S3
  # from the page (#77).
  web_viewer_origins = distinct(concat(
    ["https://${aws_cloudfront_distribution.web.domain_name}"],
    [for alias in local.web_aliases : "https://${alias}"],
  ))
}

# CloudFront injects this header on every /api/* request to the Function URL.
# The API rejects HTTP requests missing it, so direct Function URL calls cannot
# spoof X-Forwarded-For to bypass per-IP web-session limits (#79 follow-up).
resource "random_password" "cloudfront_origin_secret" {
  length  = 64
  special = false
}

resource "aws_s3_bucket" "web" {
  bucket_prefix = "${var.app_name}-web-"

  # The site is rebuilt from the repository on every release, so teardown may
  # empty the bucket.
  force_destroy = true

  tags = {
    Name = "${var.app_name}-web"
  }
}

resource "aws_s3_bucket_ownership_controls" "web" {
  bucket = aws_s3_bucket.web.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_public_access_block" "web" {
  bucket = aws_s3_bucket.web.id

  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "web" {
  bucket = aws_s3_bucket.web.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
    bucket_key_enabled = true
  }
}

data "aws_iam_policy_document" "web_bucket" {
  statement {
    sid     = "DenyInsecureTransport"
    effect  = "Deny"
    actions = ["s3:*"]

    principals {
      type        = "*"
      identifiers = ["*"]
    }

    resources = [aws_s3_bucket.web.arn, "${aws_s3_bucket.web.arn}/*"]

    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }

  # The CloudFront distribution is the only reader. This is not a public
  # policy: S3 can evaluate the SourceArn condition.
  statement {
    sid       = "AllowCloudFrontRead"
    effect    = "Allow"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.web.arn}/*"]

    principals {
      type        = "Service"
      identifiers = ["cloudfront.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "AWS:SourceArn"
      values   = [aws_cloudfront_distribution.web.arn]
    }
  }
}

resource "aws_s3_bucket_policy" "web" {
  bucket = aws_s3_bucket.web.id
  policy = data.aws_iam_policy_document.web_bucket.json

  depends_on = [aws_s3_bucket_public_access_block.web]
}

resource "aws_cloudfront_origin_access_control" "web" {
  name                              = "${var.app_name}-web"
  description                       = "CloudFront access to the EchoForge web bucket"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

# Mirror the Firebase Hosting security headers and HTML no-cache (firebase.json).
resource "aws_cloudfront_response_headers_policy" "web" {
  name    = "${var.app_name}-web-security"
  comment = "Security headers for the EchoForge web app (#79)"

  security_headers_config {
    content_type_options {
      override = true
    }

    frame_options {
      frame_option = "DENY"
      override     = true
    }

    referrer_policy {
      referrer_policy = "strict-origin-when-cross-origin"
      override        = true
    }

    strict_transport_security {
      access_control_max_age_sec = 31536000
      include_subdomains         = true
      preload                    = false
      override                   = true
    }
  }

  # Every other path is index.html, which must be revalidated on each visit so
  # a new release is picked up (firebase.json sets no-cache for HTML).
  custom_headers_config {
    items {
      header   = "Cache-Control"
      value    = "no-cache"
      override = true
    }
  }
}

# The same headers plus an immutable Cache-Control for /assets/*, matching
# firebase.json's one-year cache for hashed Vite files.
resource "aws_cloudfront_response_headers_policy" "web_assets" {
  name    = "${var.app_name}-web-assets-headers"
  comment = "Security and cache headers for hashed EchoForge web assets (#79)"

  security_headers_config {
    content_type_options {
      override = true
    }

    frame_options {
      frame_option = "DENY"
      override     = true
    }

    referrer_policy {
      referrer_policy = "strict-origin-when-cross-origin"
      override        = true
    }

    strict_transport_security {
      access_control_max_age_sec = 31536000
      include_subdomains         = true
      preload                    = false
      override                   = true
    }
  }

  custom_headers_config {
    items {
      header   = "Cache-Control"
      value    = "public, max-age=31536000, immutable"
      override = true
    }
  }
}

resource "aws_cloudfront_cache_policy" "web_assets" {
  name        = "${var.app_name}-web-assets"
  comment     = "One-year cache for hashed Vite assets (#79)"
  default_ttl = 31536000
  max_ttl     = 31536000
  min_ttl     = 0

  parameters_in_cache_key_and_forwarded_to_origin {
    enable_accept_encoding_brotli = true
    enable_accept_encoding_gzip   = true

    cookies_config {
      cookie_behavior = "none"
    }

    headers_config {
      header_behavior = "none"
    }

    query_strings_config {
      query_string_behavior = "none"
    }
  }
}

data "aws_cloudfront_cache_policy" "disabled" {
  name = "Managed-CachingDisabled"
}

data "aws_cloudfront_origin_request_policy" "all_viewer_except_host" {
  name = "Managed-AllViewerExceptHostHeader"
}

# The API behaviour does not serve browser-rendered content; apply nosniff and
# no-store so CloudFront never caches API responses at the edge.
resource "aws_cloudfront_response_headers_policy" "api" {
  name    = "${var.app_name}-api-security"
  comment = "Security headers for EchoForge API responses via CloudFront (#79 follow-up)"

  security_headers_config {
    content_type_options {
      override = true
    }

    strict_transport_security {
      access_control_max_age_sec = 31536000
      include_subdomains         = true
      preload                    = false
      override                   = true
    }
  }

  custom_headers_config {
    items {
      header   = "Cache-Control"
      value    = "no-store"
      override = true
    }
  }
}

# Client-side routes are hash-based, so the server only ever sees "/". This
# still gives a SPA fallback for a path without a file extension and, unlike a
# distribution-wide custom error response, leaves API 404/403 responses alone.
resource "aws_cloudfront_function" "web_spa" {
  name    = "${var.app_name}-web-spa"
  runtime = "cloudfront-js-2.0"
  comment = "SPA fallback for the EchoForge web app (#79)"
  publish = true

  code = <<-EOT
    function handler(event) {
      var request = event.request;
      if (!request.uri.includes('.')) {
        request.uri = '/index.html';
      }
      return request;
    }
  EOT
}

resource "aws_cloudfront_distribution" "web" {
  enabled             = true
  is_ipv6_enabled     = true
  comment             = "EchoForge web app (#79)"
  default_root_object = "index.html"
  price_class         = var.web_price_class
  aliases             = local.web_aliases
  http_version        = "http2and3"

  origin {
    domain_name              = aws_s3_bucket.web.bucket_regional_domain_name
    origin_id                = "web"
    origin_access_control_id = aws_cloudfront_origin_access_control.web.id
  }

  origin {
    domain_name = local.api_origin_domain
    origin_id   = "api"

    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]

      # CloudFront caps the read timeout at 60 seconds, which matches the
      # default API Lambda timeout.
      origin_read_timeout = 60
    }

    custom_header {
      name  = "x-cloudfront-origin-verify"
      value = random_password.cloudfront_origin_secret.result
    }
  }

  # index.html and any other unhashed files are revalidated every time, like
  # firebase.json's no-cache HTML.
  default_cache_behavior {
    target_origin_id       = "web"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    cache_policy_id        = data.aws_cloudfront_cache_policy.disabled.id
    compress               = true

    response_headers_policy_id = aws_cloudfront_response_headers_policy.web.id

    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.web_spa.arn
    }
  }

  ordered_cache_behavior {
    path_pattern           = "/assets/*"
    target_origin_id       = "web"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    cache_policy_id        = aws_cloudfront_cache_policy.web_assets.id
    compress               = true

    response_headers_policy_id = aws_cloudfront_response_headers_policy.web_assets.id
  }

  # The API shares the viewer's origin, so the browser needs no CORS. Forward
  # everything except Host (the Function URL needs its own host) and never
  # cache a response. CloudFront adds a secret origin header; the API rejects
  # requests without it so direct Function URL calls cannot spoof client IPs.
  ordered_cache_behavior {
    path_pattern           = "/api/*"
    target_origin_id       = "api"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]
    cached_methods         = ["GET", "HEAD"]
    cache_policy_id        = data.aws_cloudfront_cache_policy.disabled.id
    compress               = true

    origin_request_policy_id   = data.aws_cloudfront_origin_request_policy.all_viewer_except_host.id
    response_headers_policy_id = aws_cloudfront_response_headers_policy.api.id
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = local.web_domain == ""
    acm_certificate_arn            = local.web_certificate_arn
    ssl_support_method             = local.web_domain == "" ? null : "sni-only"
    minimum_protocol_version       = local.web_domain == "" ? null : "TLSv1.2_2021"
  }
}

# An optional custom domain. Either the operator supplies an issued
# certificate (web_certificate_arn), or Terraform creates one here with DNS
# validation. In both cases the certificate must be in us-east-1.
resource "aws_acm_certificate" "web" {
  count             = local.web_create_certificate ? 1 : 0
  provider          = aws.us_east_1
  domain_name       = local.web_domain
  validation_method = "DNS"

  lifecycle {
    create_before_destroy = true

    precondition {
      condition     = var.web_hosted_zone_id != ""
      error_message = "Set web_hosted_zone_id to create and validate the ACM certificate, or set web_certificate_arn to an issued certificate in us-east-1."
    }
  }

  tags = {
    Name = "${var.app_name}-web"
  }
}

resource "aws_route53_record" "web_validation" {
  count   = local.web_create_certificate ? 1 : 0
  zone_id = var.web_hosted_zone_id

  # There is one validation option for the single-domain certificate.
  name    = one(aws_acm_certificate.web[0].domain_validation_options).resource_record_name
  type    = one(aws_acm_certificate.web[0].domain_validation_options).resource_record_type
  records = [one(aws_acm_certificate.web[0].domain_validation_options).resource_record_value]
  ttl     = 60

  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "web" {
  count                   = local.web_create_certificate ? 1 : 0
  provider                = aws.us_east_1
  certificate_arn         = aws_acm_certificate.web[0].arn
  validation_record_fqdns = [aws_route53_record.web_validation[0].fqdn]

  timeouts {
    create = "30m"
  }
}

resource "aws_route53_record" "web_alias" {
  count           = local.web_domain != "" && var.web_hosted_zone_id != "" ? 1 : 0
  zone_id         = var.web_hosted_zone_id
  name            = local.web_domain
  type            = "A"
  allow_overwrite = true

  alias {
    name                   = aws_cloudfront_distribution.web.domain_name
    zone_id                = aws_cloudfront_distribution.web.hosted_zone_id
    evaluate_target_health = false
  }
}

resource "aws_route53_record" "web_alias_ipv6" {
  count           = local.web_domain != "" && var.web_hosted_zone_id != "" ? 1 : 0
  zone_id         = var.web_hosted_zone_id
  name            = local.web_domain
  type            = "AAAA"
  allow_overwrite = true

  alias {
    name                   = aws_cloudfront_distribution.web.domain_name
    zone_id                = aws_cloudfront_distribution.web.hosted_zone_id
    evaluate_target_health = false
  }
}
