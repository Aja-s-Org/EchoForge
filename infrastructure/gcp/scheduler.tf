resource "google_project_service" "cloud_scheduler" {
  project            = var.gcp_project_id
  service            = "cloudscheduler.googleapis.com"
  disable_on_destroy = false
}

# Recovers expired leases, dead workers and queued messages that were dropped
# or dead-lettered. The route authenticates the OIDC token in the API itself.
resource "google_cloud_scheduler_job" "sweep" {
  project   = var.gcp_project_id
  region    = var.gcp_region
  name      = "${var.app_name}-voice-job-sweep"
  schedule  = "*/1 * * * *"
  time_zone = "UTC"

  http_target {
    http_method = "POST"
    uri         = local.sweep_url
    oidc_token {
      service_account_email = google_service_account.scheduler_sa.email
      audience              = local.sweep_url
    }
  }

  depends_on = [
    google_project_service.cloud_scheduler,
    google_service_account_iam_member.scheduler_token_creator,
  ]
}
