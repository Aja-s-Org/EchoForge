# User accounts (#114): email + password sign-in with a Cognito user pool.
#
# The Lite tier is free up to 10,000 monthly active users, and the pool is
# billed per active user only, so it adds no always-on cost. Emails (sign-up
# codes and password resets) use Cognito's built-in sender, which allows about
# 50 messages a day, unless cognito_ses_email moves them onto the SES identity
# the "clone finished" emails use (#120 and #147, notify.tf).
#
# The browser never calls Cognito directly. The app client has a secret, so
# Cognito refuses SignUp, InitiateAuth, ForgotPassword and the other public
# calls unless they carry a SECRET_HASH only the API can compute. The API checks
# Turnstile first (apps/backend-api/src/app/account.controller.ts).
resource "aws_cognito_user_pool" "accounts" {
  name           = "${var.app_name}-accounts"
  user_pool_tier = "LITE"

  # Accounts are keyed by email; Cognito generates a UUID username (the sub).
  username_attributes      = ["email"]
  auto_verified_attributes = ["email"]

  username_configuration {
    case_sensitive = false
  }

  # Deleting the pool deletes every account. Turn this off by hand first if
  # the pool ever really has to go.
  deletion_protection = var.cognito_deletion_protection ? "ACTIVE" : "INACTIVE"

  mfa_configuration = "OFF"

  password_policy {
    minimum_length                   = 8
    require_lowercase                = true
    require_uppercase                = true
    require_numbers                  = true
    require_symbols                  = false
    temporary_password_validity_days = 7
  }

  account_recovery_setting {
    recovery_mechanism {
      name     = "verified_email"
      priority = 1
    }
  }

  # Off (the default): Cognito's built-in sender, exactly as before #147, so
  # the pool shows no diff. On (cognito_ses_email): the SES identity from
  # notify.tf. Either way UpdateUserPool changes it in place; no
  # email_configuration argument forces a new pool. Cognito checks the
  # identity is verified during that update, so turn it on only after the
  # sender is verified and SES production access is granted. Cognito sends
  # through its AWSServiceRoleForAmazonCognitoIdpEmailService service-linked
  # role, which it creates on the first such update (ci.tf lets the deploy
  # role do that); a same-account identity needs no sending-authorization
  # policy.
  email_configuration {
    email_sending_account = local.cognito_ses_email ? "DEVELOPER" : "COGNITO_DEFAULT"
    source_arn            = local.cognito_ses_email ? aws_sesv2_email_identity.notify[0].arn : null
    from_email_address    = local.cognito_ses_email ? local.cognito_from_address : null
  }

  verification_message_template {
    default_email_option = "CONFIRM_WITH_CODE"
    email_subject        = "Your EchoForge code"
    # The same template carries sign-up and password-reset codes, which expire
    # at different times, so it states no expiry.
    email_message = "Your EchoForge code is {####}. If you didn't ask for it, you can ignore this email."
  }

  # Changing the email keeps the old one until the new one is confirmed.
  user_attribute_update_settings {
    attributes_require_verification_before_update = ["email"]
  }

  admin_create_user_config {
    allow_admin_create_user_only = false
  }

  # Theme preference (#116): light, dark or system, set from the settings
  # page. Cognito only lets a pool's schema grow: Terraform adds this with
  # AddCustomAttributes, in place. Never change or remove a schema block; the
  # API refuses that and the only way out is a new pool, which loses every
  # account. Standard attributes (email, name) keep their defaults and are
  # deliberately not listed.
  schema {
    name                     = "theme"
    attribute_data_type      = "String"
    mutable                  = true
    developer_only_attribute = false
    required                 = false

    string_attribute_constraints {
      min_length = 1
      max_length = 16
    }
  }

  # "Email me when long clones finish" (#120): `on` or `off`, set from the
  # settings page; no value means on. Added the same way as custom:theme,
  # with AddCustomAttributes, in place. The same rule applies: never change
  # or remove this block once it is applied.
  schema {
    name                     = "notify_long"
    attribute_data_type      = "String"
    mutable                  = true
    developer_only_attribute = false
    required                 = false

    string_attribute_constraints {
      min_length = 1
      max_length = 8
    }
  }

  # Admin bootstrap (#117, admin.tf): adds accounts listed in admin_emails to
  # the admin group when they confirm. lambda_config is updated in place
  # (UpdateUserPool), so adding or changing it never replaces the pool.
  lambda_config {
    post_confirmation = aws_lambda_function.admin_bootstrap.arn
  }

  tags = { Name = "${var.app_name}-accounts" }
}

resource "aws_cognito_user_pool_client" "web" {
  name         = "${var.app_name}-web"
  user_pool_id = aws_cognito_user_pool.accounts.id

  # Confidential client: only the API knows the secret (see above).
  generate_secret = true

  # USER_PASSWORD_AUTH: the API forwards the password to Cognito over TLS.
  explicit_auth_flows = [
    "ALLOW_USER_PASSWORD_AUTH",
    "ALLOW_REFRESH_TOKEN_AUTH",
  ]

  # No hosted UI or OAuth flows yet.
  supported_identity_providers = ["COGNITO"]

  # Unknown emails fail like a wrong password at log-in and password reset.
  prevent_user_existence_errors = "ENABLED"
  enable_token_revocation       = true

  # The API checks ID tokens statelessly, so a token stays valid until it
  # expires even after logout. Keep it short; the browser refreshes it.
  id_token_validity      = var.cognito_id_token_validity_minutes
  access_token_validity  = var.cognito_id_token_validity_minutes
  refresh_token_validity = var.cognito_refresh_token_validity_days
  auth_session_validity  = 3

  token_validity_units {
    id_token      = "minutes"
    access_token  = "minutes"
    refresh_token = "days"
  }

  # The settings page (#116) changes name, email, custom:theme and
  # custom:notify_long (#120) with the user's own access token, so the client
  # must be allowed to write them. Both custom attributes are readable so they
  # appear in the ID token at log-in.
  read_attributes  = ["email", "email_verified", "name", "custom:theme", "custom:notify_long"]
  write_attributes = ["email", "name", "custom:theme", "custom:notify_long"]
}
