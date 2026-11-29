# Queue of clone requests. The API publishes { jobId }; Pub/Sub pushes each
# message to the dispatcher, which reserves one of the shared concurrency slots
# before starting the Cloud Run job.
resource "google_pubsub_topic" "clone_jobs" {
  name = "${var.app_name}-clone-jobs"
}

resource "google_pubsub_topic_iam_member" "api_clone_jobs_publisher" {
  project = var.gcp_project_id
  topic   = google_pubsub_topic.clone_jobs.name
  role    = "roles/pubsub.publisher"
  member  = "serviceAccount:${google_service_account.backend_sa.email}"
}

# The API may start only the voice-clone job, and only with env overrides so it
# can set JOB_ID for one queued document.
resource "google_cloud_run_v2_job_iam_member" "api_job_executor" {
  project  = var.gcp_project_id
  location = google_cloud_run_v2_job.voice_clone.location
  name     = google_cloud_run_v2_job.voice_clone.name
  role     = "roles/run.jobsExecutorWithOverrides"
  member   = "serviceAccount:${google_service_account.backend_sa.email}"
}

resource "google_pubsub_topic" "clone_jobs_dlq" {
  name = "${var.app_name}-clone-jobs-dlq"
}

resource "google_pubsub_topic" "job_events_dlq" {
  name = "${var.app_name}-job-events-dlq"
}

locals {
  clone_dispatcher_url = "${module.gcp_api.api_url}/api/internal/clone-jobs"
  job_events_url       = "${module.gcp_api.api_url}/api/internal/job-events"
  sweep_url            = "${module.gcp_api.api_url}/api/internal/sweep"
  pubsub_service_agent = "serviceAccount:service-${data.google_project.current.number}@gcp-sa-pubsub.iam.gserviceaccount.com"
}

resource "google_pubsub_subscription" "clone_jobs_dispatcher" {
  name  = "${var.app_name}-clone-jobs-dispatcher"
  topic = google_pubsub_topic.clone_jobs.name

  # A cold API start plus the slot transaction and Cloud Run job launch can
  # take longer than Pub/Sub's 20 s default ack deadline.
  ack_deadline_seconds       = 60
  message_retention_duration = "604800s" # 7 days

  push_config {
    push_endpoint = local.clone_dispatcher_url
    oidc_token {
      service_account_email = google_service_account.push_sa.email
      audience              = local.clone_dispatcher_url
    }
  }

  retry_policy {
    minimum_backoff = "10s"
    maximum_backoff = "600s"
  }

  dead_letter_policy {
    dead_letter_topic     = google_pubsub_topic.clone_jobs_dlq.id
    max_delivery_attempts = 100
  }

  depends_on = [google_service_account_iam_member.pubsub_push_token_creator]
}

resource "google_pubsub_subscription" "job_events_handler" {
  name                    = "${var.app_name}-job-events-handler"
  topic                   = google_pubsub_topic.job_events.name
  enable_message_ordering = true

  push_config {
    push_endpoint = local.job_events_url
    oidc_token {
      service_account_email = google_service_account.push_sa.email
      audience              = local.job_events_url
    }
  }

  retry_policy {
    minimum_backoff = "10s"
    maximum_backoff = "600s"
  }

  dead_letter_policy {
    dead_letter_topic     = google_pubsub_topic.job_events_dlq.id
    max_delivery_attempts = 10
  }

  depends_on = [google_service_account_iam_member.pubsub_push_token_creator]
}

# Dead-lettering needs the Pub/Sub service agent to publish to the DLQ topics
# and to consume the source subscriptions. The OIDC identity also needs
# subscriber access on each push subscription.
resource "google_pubsub_topic_iam_member" "clone_dlq_publisher" {
  project = var.gcp_project_id
  topic   = google_pubsub_topic.clone_jobs_dlq.name
  role    = "roles/pubsub.publisher"
  member  = local.pubsub_service_agent
}

resource "google_pubsub_topic_iam_member" "job_events_dlq_publisher" {
  project = var.gcp_project_id
  topic   = google_pubsub_topic.job_events_dlq.name
  role    = "roles/pubsub.publisher"
  member  = local.pubsub_service_agent
}

resource "google_pubsub_subscription_iam_member" "clone_dispatcher_service_agent" {
  subscription = google_pubsub_subscription.clone_jobs_dispatcher.name
  role         = "roles/pubsub.subscriber"
  member       = local.pubsub_service_agent
}

resource "google_pubsub_subscription_iam_member" "job_events_service_agent" {
  subscription = google_pubsub_subscription.job_events_handler.name
  role         = "roles/pubsub.subscriber"
  member       = local.pubsub_service_agent
}

resource "google_pubsub_subscription_iam_member" "clone_dispatcher_push_sa" {
  subscription = google_pubsub_subscription.clone_jobs_dispatcher.name
  role         = "roles/pubsub.subscriber"
  member       = "serviceAccount:${google_service_account.push_sa.email}"
}

resource "google_pubsub_subscription_iam_member" "job_events_push_sa" {
  subscription = google_pubsub_subscription.job_events_handler.name
  role         = "roles/pubsub.subscriber"
  member       = "serviceAccount:${google_service_account.push_sa.email}"
}
