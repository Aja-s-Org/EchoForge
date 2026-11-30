# To deploy to GCP
module "gcp_api" {
  source                 = "../modules/gcp_backend"
  app_name               = var.app_name
  docker_image           = local.backend_api_image
  bucket_name            = google_storage_bucket.samples.name
  gcp_region             = var.gcp_region
  voice_sample_max_bytes = var.voice_sample_max_bytes
  service_account_email  = google_service_account.backend_sa.email
  firestore_collection   = var.firestore_collection
  voice_job_ttl_days     = var.voice_job_ttl_days
  gcp_project_id         = var.gcp_project_id
  clone_jobs_topic       = google_pubsub_topic.clone_jobs.name
  voice_clone_job_name   = google_cloud_run_v2_job.voice_clone.name
  internal_service_accounts = join(",", [
    google_service_account.push_sa.email,
    google_service_account.scheduler_sa.email,
  ])
  voice_job_max_concurrent     = var.voice_job_max_concurrent
  voice_job_republish_after_ms = var.voice_job_republish_after_ms

  voice_job_deadline_seconds     = local.voice_job_deadline_seconds
  voice_clone_startup_seconds    = var.voice_clone_startup_seconds
  voice_clone_seconds_per_char   = var.voice_clone_seconds_per_char
  voice_clone_transcribe_seconds = var.voice_clone_transcribe_seconds

  extra_env = merge(local.api_split_env, local.api_gpu_env)
}

output "api_url" {
  value = module.gcp_api.api_url
}

output "voice_inference_model_bucket" {
  description = "MODEL_BUCKET for `nx run voice-inference:stage-models`"
  value       = local.model_bucket_uri
}

output "models_bucket" {
  description = "Bucket holding the staged model files (read by the Cloud Build stage-models step)"
  value       = google_storage_bucket.models.name
}

output "image_tag" {
  description = "Release tag of the deployed images"
  value       = var.image_tag
}

output "samples_bucket" {
  description = "Bucket holding voice samples and results (ECHOFORGE_SAMPLES_BUCKET)"
  value       = google_storage_bucket.samples.name
}

output "voice_clone_job_name" {
  description = "Cloud Run job to execute with JOB_ID set to a queued document"
  value       = google_cloud_run_v2_job.voice_clone.name
}

output "job_events_topic" {
  description = "Pub/Sub topic carrying voice job progress events"
  value       = google_pubsub_topic.job_events.name
}

output "clone_jobs_topic" {
  description = "Pub/Sub topic carrying queued clone job IDs"
  value       = google_pubsub_topic.clone_jobs.name
}

output "internal_service_accounts" {
  description = "OIDC identities accepted by the internal API routes"
  value = [
    google_service_account.push_sa.email,
    google_service_account.scheduler_sa.email,
  ]
}
