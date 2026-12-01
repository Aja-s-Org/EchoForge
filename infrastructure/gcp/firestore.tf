# Job store for the stateless API and the Cloud Run worker. The Pub/Sub topic
# and worker job are in job-events.tf and voice-job.tf; #32 adds the dispatcher.
resource "google_project_service" "firestore" {
  project            = var.gcp_project_id
  service            = "firestore.googleapis.com"
  disable_on_destroy = false
}

resource "google_firestore_database" "voice_jobs" {
  project     = var.gcp_project_id
  name        = "(default)"
  location_id = var.gcp_region
  type        = "FIRESTORE_NATIVE"

  # Delete the database (and every job and session record) on destroy. With
  # the provider default, ABANDON, a teardown would leave it behind.
  deletion_policy = "DELETE"

  depends_on = [google_project_service.firestore]
}

# Match the samples bucket's one-day lifecycle. The API sets the expiresAt
# field on every job; TTL deletes the document after that timestamp.
resource "google_firestore_field" "voice_jobs_ttl" {
  project    = var.gcp_project_id
  database   = google_firestore_database.voice_jobs.name
  collection = var.firestore_collection
  field      = "expiresAt"

  # An empty block enables TTL on the configured field.
  ttl_config {}
}

# Per-IP session records (#58) only need to live until the token expires; TTL
# keeps the collection from growing forever and the counters cheap to query.
resource "google_firestore_field" "web_sessions_ttl" {
  project    = var.gcp_project_id
  database   = google_firestore_database.voice_jobs.name
  collection = "web-sessions"
  field      = "expiresAt"

  ttl_config {}
}
