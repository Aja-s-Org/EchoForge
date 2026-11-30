locals {
  # The worker stops itself at this point and publishes a timeout failure,
  # instead of being killed by Cloud Run at the task timeout.
  voice_job_deadline_seconds = var.voice_job_task_timeout_seconds - var.voice_job_deadline_margin_seconds
}

# One Cloud Run job execution runs one clone. max_retries is zero: a retry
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
        image   = var.gcp_voice_inference_image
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
          value = "gs://${google_storage_bucket.models.name}/${var.voice_inference_model_prefix}"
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
