# Progress events for one clone job execution. The push subscription, its
# dead-letter topic and the API route are deliberately left to #32.
resource "google_pubsub_topic" "job_events" {
  name = "${var.app_name}-job-events"
}

resource "google_pubsub_topic_iam_member" "voice_inference_publisher" {
  project = var.gcp_project_id
  topic   = google_pubsub_topic.job_events.name
  role    = "roles/pubsub.publisher"
  member  = "serviceAccount:${google_service_account.voice_inference_sa.email}"
}
