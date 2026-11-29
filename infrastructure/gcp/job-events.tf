# Progress events for one clone job execution. The worker publishes with the
# job ID as ordering key; the push subscription enables ordered delivery.
resource "google_pubsub_topic" "job_events" {
  name = "${var.app_name}-job-events"
}

resource "google_pubsub_topic_iam_member" "voice_clone_publisher" {
  project = var.gcp_project_id
  topic   = google_pubsub_topic.job_events.name
  role    = "roles/pubsub.publisher"
  member  = "serviceAccount:${google_service_account.voice_clone_sa.email}"
}
