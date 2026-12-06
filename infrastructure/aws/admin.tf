# Admin role (#117). Members of the `admin` Cognito group get the `admin`
# role from the `cognito:groups` claim in their ID token: stateless, with no
# role table. The API checks it on every /voice/admin/* request
# (apps/backend-api/src/auth/admin-role.ts).
resource "aws_cognito_user_group" "admin" {
  name         = local.admin_group_name
  user_pool_id = aws_cognito_user_pool.accounts.id
  description  = "EchoForge admins: unlimited credits and the admin tools (#117)"
}

# ----- Bootstrap: a post-confirmation trigger -----
#
# An account whose email is in var.admin_emails joins the group when it
# confirms its email (at sign-up, or after a password reset). The list is
# passed to the function as an environment variable and never committed; the
# deploy workflow reads it from the ADMIN_EMAILS GitHub secret or variable.
# Accounts that confirmed before can be added by hand; see README.md.
#
# Adding the trigger changes only the pool's lambda_config, which Terraform
# applies in place with UpdateUserPool: the pool and its accounts are kept.
# The function costs nothing while idle and runs once per confirmation.
locals {
  admin_bootstrap_function_name = "${var.app_name}-admin-bootstrap"
  # A plain value, not the group resource: the pool references the function,
  # so the function must not depend on anything that depends on the pool.
  admin_group_name = "admin"
}

data "archive_file" "admin_bootstrap" {
  type        = "zip"
  source_file = "${path.module}/functions/admin-bootstrap/index.mjs"
  # `build` is gitignored; the zip is recreated on every plan.
  output_path = "${path.module}/build/admin-bootstrap.zip"
}

data "aws_iam_policy_document" "admin_bootstrap_assume_role" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "admin_bootstrap" {
  name                 = local.admin_bootstrap_function_name
  description          = "Cognito post-confirmation trigger that adds listed admins to the admin group (#117)"
  assume_role_policy   = data.aws_iam_policy_document.admin_bootstrap_assume_role.json
  permissions_boundary = aws_iam_policy.permissions_boundary.arn

  tags = { Name = local.admin_bootstrap_function_name }
}

resource "aws_cloudwatch_log_group" "admin_bootstrap" {
  name              = "/aws/lambda/${local.admin_bootstrap_function_name}"
  retention_in_days = var.log_retention_days

  tags = { Name = "/aws/lambda/${local.admin_bootstrap_function_name}" }
}

# Scoped to this pool and group only. It references the pool, which
# references the function, which references the role: no cycle, because the
# function does not wait for this policy.
data "aws_iam_policy_document" "admin_bootstrap" {
  statement {
    sid       = "AddToAdminGroup"
    actions   = ["cognito-idp:AdminAddUserToGroup"]
    resources = [aws_cognito_user_pool.accounts.arn]
  }

  statement {
    sid = "WriteLogs"
    actions = [
      "logs:CreateLogStream",
      "logs:PutLogEvents",
    ]
    resources = ["${aws_cloudwatch_log_group.admin_bootstrap.arn}:*"]
  }
}

resource "aws_iam_role_policy" "admin_bootstrap" {
  name   = "admin-bootstrap"
  role   = aws_iam_role.admin_bootstrap.id
  policy = data.aws_iam_policy_document.admin_bootstrap.json
}

resource "aws_lambda_function" "admin_bootstrap" {
  function_name    = local.admin_bootstrap_function_name
  description      = "Adds accounts listed in admin_emails to the admin group when they confirm (#117)"
  role             = aws_iam_role.admin_bootstrap.arn
  runtime          = "nodejs22.x"
  handler          = "index.handler"
  filename         = data.archive_file.admin_bootstrap.output_path
  source_code_hash = data.archive_file.admin_bootstrap.output_base64sha256
  # Graviton, like the API Lambda. Cognito waits at most 5 s for a trigger.
  architectures = ["arm64"]
  memory_size   = 128
  timeout       = 5

  environment {
    variables = {
      ADMIN_EMAILS = join(",", var.admin_emails)
      ADMIN_GROUP  = local.admin_group_name
    }
  }

  depends_on = [aws_cloudwatch_log_group.admin_bootstrap]

  tags = { Name = local.admin_bootstrap_function_name }
}

resource "aws_lambda_permission" "admin_bootstrap_cognito" {
  statement_id  = "AllowCognitoPostConfirmation"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.admin_bootstrap.function_name
  principal     = "cognito-idp.amazonaws.com"
  source_arn    = aws_cognito_user_pool.accounts.arn
}

# ----- The API's admin tools -----
#
# Search, disable and enable act on any user in the pool, so unlike the
# account routes they need IAM permission. Only these actions, only on this
# pool. The API checks the admin role before calling any of them.
data "aws_iam_policy_document" "api_lambda_cognito_admin" {
  statement {
    sid = "AdminTools"
    actions = [
      "cognito-idp:ListUsers",
      "cognito-idp:AdminGetUser",
      "cognito-idp:AdminListGroupsForUser",
      "cognito-idp:AdminDisableUser",
      "cognito-idp:AdminEnableUser",
      "cognito-idp:AdminUserGlobalSignOut",
    ]
    resources = [aws_cognito_user_pool.accounts.arn]
  }
}

resource "aws_iam_role_policy" "api_lambda_cognito_admin" {
  name   = "cognito-admin-tools"
  role   = aws_iam_role.api_lambda.id
  policy = data.aws_iam_policy_document.api_lambda_cognito_admin.json
}
