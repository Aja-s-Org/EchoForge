# Long clones on a Vertex AI L4 endpoint (#52).
#
# The Cloud Run job stays the coordinator: it claims the job, heartbeats,
# publishes events and enforces the deadline, and sends generation to the
# endpoint. The endpoint, model and scale-to-zero deployment are created by
# scripts/vertex-gpu-endpoint.sh; this file holds the identities, permissions
# and settings, all gated on voice_gpu_enabled.

locals {
  gpu = var.voice_gpu_enabled ? 1 : 0
  # Routing starts only once the endpoint exists. The first apply with
  # voice_gpu_enabled creates the identity the endpoint script deploys with;
  # the second, with the printed URL, turns routing on.
  gpu_routing = var.voice_gpu_enabled && var.voice_gpu_predict_url != ""

  # Settings the job needs to call the endpoint.
  voice_job_gpu_env = local.gpu_routing ? {
    VOICE_GPU_PREDICT_URL             = var.voice_gpu_predict_url
    VOICE_GPU_SCALEUP_TIMEOUT_SECONDS = tostring(var.voice_gpu_scaleup_timeout_seconds)
  } : {}

  # Settings the API needs to route clones and cap GPU jobs. Without
  # VOICE_GPU_THRESHOLD_SECONDS the API sends everything to the CPU job.
  api_gpu_env = local.gpu_routing ? {
    VOICE_GPU_THRESHOLD_SECONDS  = tostring(var.voice_gpu_threshold_seconds)
    VOICE_GPU_STARTUP_SECONDS    = tostring(var.voice_gpu_startup_seconds)
    VOICE_GPU_SECONDS_PER_CHAR   = tostring(var.voice_gpu_seconds_per_char)
    VOICE_GPU_TRANSCRIBE_SECONDS = tostring(var.voice_gpu_transcribe_seconds)
    VOICE_GPU_MAX_CONCURRENT     = tostring(var.voice_gpu_max_concurrent)
  } : {}
}

check "voice_gpu_predict_url_set" {
  assert {
    condition     = !var.voice_gpu_enabled || var.voice_gpu_predict_url != ""
    error_message = "GPU routing stays off until voice_gpu_predict_url is set; run scripts/vertex-gpu-endpoint.sh, then apply again"
  }
}

# The deployed model runs as this identity: it copies the models, reads the
# sample and writes the result, like the job, but can't delete objects or
# touch Firestore and Pub/Sub.
resource "google_service_account" "voice_gpu_sa" {
  count        = local.gpu
  account_id   = "echoforge-voice-gpu-sa"
  display_name = "EchoForge Voice GPU Endpoint Identity"
  description  = "Used by the Vertex AI endpoint that runs long clones on a GPU (#52)"
}

resource "google_storage_bucket_iam_member" "voice_gpu_models_reader" {
  count  = local.gpu
  bucket = google_storage_bucket.models.name
  role   = "roles/storage.objectViewer"
  member = "serviceAccount:${google_service_account.voice_gpu_sa[0].email}"
}

resource "google_storage_bucket_iam_member" "voice_gpu_samples_viewer" {
  count  = local.gpu
  bucket = google_storage_bucket.samples.name
  role   = "roles/storage.objectViewer"
  member = "serviceAccount:${google_service_account.voice_gpu_sa[0].email}"
}

resource "google_storage_bucket_iam_member" "voice_gpu_samples_creator" {
  count  = local.gpu
  bucket = google_storage_bucket.samples.name
  role   = "roles/storage.objectCreator"
  member = "serviceAccount:${google_service_account.voice_gpu_sa[0].email}"
}

# The job may only send predictions; it can't deploy, undeploy or read models.
resource "google_project_iam_custom_role" "voice_gpu_predictor" {
  count       = local.gpu
  role_id     = "echoforgeVoiceGpuPredictor"
  title       = "EchoForge voice GPU predictor"
  description = "Send prediction requests to Vertex AI endpoints (#52)"
  permissions = ["aiplatform.endpoints.predict"]
}

resource "google_project_iam_member" "voice_clone_gpu_predictor" {
  count   = local.gpu
  project = var.gcp_project_id
  role    = google_project_iam_custom_role.voice_gpu_predictor[0].id
  member  = "serviceAccount:${google_service_account.voice_clone_sa.email}"
}

output "voice_gpu_service_account" {
  value       = var.voice_gpu_enabled ? google_service_account.voice_gpu_sa[0].email : null
  description = "Pass to scripts/vertex-gpu-endpoint.sh as the deployed model's service account"
}
