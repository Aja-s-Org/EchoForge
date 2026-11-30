locals {
  # The worker stops itself at this point and publishes a timeout failure,
  # instead of being killed by Cloud Run at the task timeout.
  voice_job_deadline_seconds = var.voice_job_task_timeout_seconds - var.voice_job_deadline_margin_seconds

  registry              = "${var.gcp_region}-docker.pkg.dev/${var.gcp_project_id}/${var.artifact_registry_repository}"
  backend_api_image     = "${local.registry}/backend-api:${var.image_tag}"
  voice_inference_image = "${local.registry}/voice-inference:${var.image_tag}"

  # models.json names the bucket prefix its files are staged under. Bump it
  # whenever the pinned files change: Cloud Build stages the new prefix before
  # this apply points the job at it (#50).
  model_prefix     = trim(jsondecode(file("${path.module}/../../apps/voice-inference/models.json")).bucketPrefix, "/")
  model_bucket_uri = "gs://${google_storage_bucket.models.name}/${local.model_prefix}"
}

# One Cloud Run job execution runs one clone, with a task per part when the
# API split it (#52). max_retries is zero: a retry
# would find the Firestore claim taken and exit without publishing anything.
resource "google_cloud_run_v2_job" "voice_clone" {
  name     = "${var.app_name}-voice-clone"
  location = var.gcp_region

  template {
    template {
      service_account = google_service_account.voice_clone_sa.email
      max_retries     = 0
      timeout         = "${var.voice_job_task_timeout_seconds}s"

      containers {
        image   = local.voice_inference_image
        command = ["python"]
        args    = ["-m", "voice_inference.worker"]

        env {
          name  = "GOOGLE_CLOUD_PROJECT"
          value = var.gcp_project_id
        }
        env {
          name  = "JOB_STORE"
          value = "firestore"
        }
        env {
          name  = "FIRESTORE_COLLECTION"
          value = var.firestore_collection
        }
        env {
          name  = "VOICE_SAMPLE_MAX_BYTES"
          value = tostring(var.voice_sample_max_bytes)
        }
        env {
          name  = "JOB_EVENTS_TOPIC"
          value = google_pubsub_topic.job_events.name
        }
        env {
          name  = "ECHOFORGE_SAMPLES_BUCKET"
          value = google_storage_bucket.samples.name
        }
        env {
          name  = "MODEL_BUCKET"
          value = local.model_bucket_uri
        }
        env {
          name  = "MODEL_DIR"
          value = "/models"
        }
        env {
          name  = "HF_HUB_OFFLINE"
          value = "1"
        }
        env {
          name  = "TRANSFORMERS_OFFLINE"
          value = "1"
        }
        env {
          # cpu_limit() reports 6-8 visible cores on a 4 vCPU Cloud Run task.
          name  = "TORCH_NUM_THREADS"
          value = var.voice_inference_cpu
        }
        env {
          name  = "VOICE_JOB_DEADLINE_SECONDS"
          value = tostring(local.voice_job_deadline_seconds)
        }
        env {
          name  = "VOICE_JOB_HEARTBEAT_SECONDS"
          value = "30"
        }
        env {
          name  = "JOB_EVENT_MIN_INTERVAL_SECONDS"
          value = "3"
        }
        # GPU endpoint settings (#52), only once GPU routing is on. Last, so
        # they don't reorder the variables above.
        dynamic "env" {
          for_each = local.voice_job_gpu_env
          content {
            name  = env.key
            value = env.value
          }
        }

        resources {
          limits = {
            cpu    = var.voice_inference_cpu
            memory = var.voice_inference_memory
          }
        }
      }
    }
  }

  depends_on = [
    google_firestore_database.voice_jobs,
    google_project_iam_member.voice_clone_sa_firestore_user,
    google_pubsub_topic_iam_member.voice_clone_publisher,
    google_storage_bucket_iam_member.voice_clone_samples_viewer,
    google_storage_bucket_iam_member.voice_clone_samples_creator,
  ]
}
