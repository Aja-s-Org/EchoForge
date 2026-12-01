# Web sessions (#58): browser tabs get short-lived JWTs instead of the API key.
# The signing key stays in Secret Manager and is injected by Cloud Run as a
# plain WEB_SESSION_SIGNING_KEY environment variable, so the API needs no
# cloud-specific SDK.

resource "google_project_service" "secretmanager" {
  project            = var.gcp_project_id
  service            = "secretmanager.googleapis.com"
  disable_on_destroy = false

  # Every secret below depends on this, so they also wait for the deploy
  # account's roles (roles/secretmanager.admin in ci.tf). Without it the first
  # apply created secrets in parallel with that grant and failed with 403.
  depends_on = [google_project_iam_member.deploy_sa]
}

# 64 generated characters (well over 32 bytes of entropy); no special characters
# so the value is safe to pass through Cloud Run's secret env injection. The
# generated value is in Terraform state, so the state bucket in ci.tf is private
# and versioned. No copy of the key is checked into the repository.
resource "random_password" "web_session_signing_key" {
  length  = 64
  special = false
}

resource "google_secret_manager_secret" "web_session_signing_key" {
  project   = var.gcp_project_id
  secret_id = "${var.app_name}-web-session-signing-key"

  replication {
    auto {}
  }

  depends_on = [google_project_service.secretmanager]
}

resource "google_secret_manager_secret_version" "web_session_signing_key" {
  secret      = google_secret_manager_secret.web_session_signing_key.id
  secret_data = random_password.web_session_signing_key.result
}

# Cloudflare Turnstile. Terraform owns the secret but never its value, so a
# release from Cloud Build cannot drop or overwrite it. Add the value once with
#   gcloud secrets versions add <app>-turnstile-secret-key --data-file=-
# then set turnstile_enabled = true to mount it. With
# web_session_require_turnstile on (the default), POST /api/web/session returns
# 503 until then instead of issuing sessions without a bot check.
resource "google_secret_manager_secret" "turnstile_secret_key" {
  project   = var.gcp_project_id
  secret_id = "${var.app_name}-turnstile-secret-key"

  replication {
    auto {}
  }

  depends_on = [google_project_service.secretmanager]
}

# API keys accepted by the API (ECHOFORGE_API_KEYS, comma-separated). Only keys
# listed here work: a key prefix alone is no longer a credential. Terraform
# creates the first version with one generated service key; add a version with
# the full list to rotate or add keys:
#   gcloud secrets versions add <app>-api-keys --data-file=-
# Cloud Run reads "latest", and Terraform never touches later versions.
resource "random_password" "service_api_key" {
  length  = 40
  special = false
}

locals {
  generated_service_api_key = "sk_${random_password.service_api_key.result}"
}

resource "google_secret_manager_secret" "api_keys" {
  project   = var.gcp_project_id
  secret_id = "${var.app_name}-api-keys"

  replication {
    auto {}
  }

  depends_on = [google_project_service.secretmanager]
}

resource "google_secret_manager_secret_version" "api_keys" {
  secret      = google_secret_manager_secret.api_keys.id
  secret_data = local.generated_service_api_key
}

resource "google_secret_manager_secret_iam_member" "api_keys_accessor" {
  project   = var.gcp_project_id
  secret_id = google_secret_manager_secret.api_keys.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.backend_sa.email}"
}

# Only the API runtime identity can read either secret. Other service accounts
# (Pub/Sub push, Scheduler, voice clone) get no Secret Manager access.
resource "google_secret_manager_secret_iam_member" "api_web_session_signing_key_accessor" {
  project   = var.gcp_project_id
  secret_id = google_secret_manager_secret.web_session_signing_key.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.backend_sa.email}"
}

resource "google_secret_manager_secret_iam_member" "api_turnstile_secret_key_accessor" {
  project   = var.gcp_project_id
  secret_id = google_secret_manager_secret.turnstile_secret_key.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.backend_sa.email}"
}
