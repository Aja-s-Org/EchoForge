# Web sessions (#58): browser tabs get short-lived JWTs instead of the API key.
# The signing key stays in Secret Manager and is injected by Cloud Run as a
# plain WEB_SESSION_SIGNING_KEY environment variable, so the API needs no
# cloud-specific SDK.

resource "google_project_service" "secretmanager" {
  project            = var.gcp_project_id
  service            = "secretmanager.googleapis.com"
  disable_on_destroy = false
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

# Cloudflare Turnstile verification is optional: with an empty root variable no
# version exists and no TURNSTILE_SECRET_KEY env var is mounted. That is the
# local-development case; production sets the sensitive root variable (for
# example through TF_VAR_turnstile_secret_key, so it is never written to disk).
resource "google_secret_manager_secret" "turnstile_secret_key" {
  project   = var.gcp_project_id
  secret_id = "${var.app_name}-turnstile-secret-key"

  replication {
    auto {}
  }

  depends_on = [google_project_service.secretmanager]
}

resource "google_secret_manager_secret_version" "turnstile_secret_key" {
  count       = var.turnstile_secret_key == "" ? 0 : 1
  secret      = google_secret_manager_secret.turnstile_secret_key.id
  secret_data = var.turnstile_secret_key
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
