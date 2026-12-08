# "Clone finished" emails (#120). When a signed-in user's long clone completes
# or fails, the API Lambda emails them through Amazon SES (about $0.10 per
# 1,000 emails, no monthly fee). The jobs table stream triggers the send
# (lambda.tf, job_failures mapping); the API reads the user's email and
# their custom:notify_long setting (cognito.tf) with AdminGetUser.
#
# Off by default: with notify_sender_email empty nothing here is created and
# the API sends nothing. Turning it on is two manual steps after the apply
# (docs/deploy/aws/notifications.md):
#   1. Click the verification link SES emails to the sender address.
#   2. Request SES production access. Until then SES delivers only to
#      verified addresses (the sandbox).
#
# Cognito's own emails (sign-up codes, password resets) use Cognito's built-in
# sender unless cognito_ses_email is on; then they go out through this
# identity too (#147, cognito.tf).
locals {
  notify_sender = trimspace(var.notify_sender_email)
  # The address is sensitive; whether there is one is not, and count needs it.
  notify_enabled = nonsensitive(local.notify_sender != "")

  # The variable's validation already requires a sender; the && keeps the
  # [0] index in cognito.tf safe whatever happens to that check.
  cognito_ses_email = var.cognito_ses_email && local.notify_enabled
  # Public in every email sent, like VOICE_NOTIFY_FROM below.
  cognito_from_address = "EchoForge <${nonsensitive(local.notify_sender)}>"

  # The CloudFront domain can't be used here: the distribution depends on the
  # API Function URL, so the Lambda can't depend on the distribution.
  notify_site_url = (
    trimspace(var.notify_site_url) != "" ? trimsuffix(trimspace(var.notify_site_url), "/") :
    local.web_domain != "" ? "https://${local.web_domain}" : ""
  )

  # nonsensitive: a sensitive value in this map would make merge() mark the
  # API Lambda's whole environment "(sensitive value)" in every plan, hiding
  # real changes. The From address is public in every email it sends, and
  # the SES identity's ARN (not sensitive) already contains it. The variable
  # itself stays sensitive so the input, and the workflow's add-mask, keep it
  # out of logs where it is not needed.
  notify_env = {
    VOICE_NOTIFY_MAILER      = local.notify_enabled ? "ses" : "off"
    VOICE_NOTIFY_FROM        = nonsensitive(local.notify_sender)
    VOICE_NOTIFY_SITE_URL    = local.notify_site_url
    VOICE_NOTIFY_MIN_SECONDS = tostring(var.notify_min_seconds)
  }
}

# A single verified sender address. A domain identity with DKIM delivers
# better; switch to one when the site has its own domain.
resource "aws_sesv2_email_identity" "notify" {
  count          = local.notify_enabled ? 1 : 0
  email_identity = local.notify_sender

  tags = { Name = "${var.app_name}-notify" }
}

# The API may send only as this identity: no other sender, no other SES
# action. While the account is in the SES sandbox, SES delivers only to
# verified recipients and may also check this permission against the
# recipient's identity, so test sends can fail until production access is
# granted. The API logs such a failure and does not retry it.
data "aws_iam_policy_document" "api_lambda_ses" {
  count = local.notify_enabled ? 1 : 0

  statement {
    sid       = "SendCloneFinishedEmails"
    actions   = ["ses:SendEmail"]
    resources = [aws_sesv2_email_identity.notify[0].arn]
  }
}

resource "aws_iam_role_policy" "api_lambda_ses" {
  count  = local.notify_enabled ? 1 : 0
  name   = "ses-send-clone-emails"
  role   = aws_iam_role.api_lambda.id
  policy = data.aws_iam_policy_document.api_lambda_ses[0].json
}
