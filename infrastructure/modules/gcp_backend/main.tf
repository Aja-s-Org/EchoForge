# 1. The Cloud Run Service (Your NestJS Container)
resource "google_cloud_run_v2_service" "api" {
  name     = "${var.app_name}-api"
  location = var.gcp_region

  # Cloud Run v2 handles ingress routing elegantly
  ingress = "INGRESS_TRAFFIC_ALL"

  template {
    # NEW: Tell Cloud Run to assume this specific identity!
    service_account = var.service_account_email

    # Execution is dispatched through Pub/Sub/Cloud Run jobs. Keep one
    # always-on instance until #33 scales the API to zero.
    scaling {
      min_instance_count = 1
      max_instance_count = 1
    }

    containers {
      image = var.docker_image

      # Injecting the environment variables for your NestJS app
      env {
        name  = "CLOUD_PROVIDER"
        value = "gcp"
      }
      env {
        name  = "ECHOFORGE_SAMPLES_BUCKET"
        value = var.bucket_name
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
        name  = "VOICE_JOB_TTL_MS"
        value = tostring(var.voice_job_ttl_days * 24 * 60 * 60 * 1000)
      }
      env {
        name  = "VOICE_INFERENCE_URL"
        value = var.voice_inference_url
      }
      env {
        # Call the private inference service with this service account's identity token
        name  = "VOICE_INFERENCE_AUTH"
        value = "gcp-id-token"
      }
      env {
        # Wait as long as the inference service allows a request to run
        name  = "VOICE_INFERENCE_TIMEOUT_MS"
        value = tostring(var.voice_inference_timeout_seconds * 1000)
      }
      env {
        name  = "GCP_PROJECT_ID"
        value = var.gcp_project_id
      }
      env {
        name  = "GCP_REGION"
        value = var.gcp_region
      }
      env {
        name  = "CLONE_JOBS_TOPIC"
        value = var.clone_jobs_topic
      }
      env {
        name  = "VOICE_CLONE_JOB_NAME"
        value = var.voice_clone_job_name
      }
      env {
        name  = "VOICE_JOB_MAX_CONCURRENT"
        value = tostring(var.voice_job_max_concurrent)
      }
      env {
        name  = "VOICE_JOB_REPUBLISH_AFTER_MS"
        value = tostring(var.voice_job_republish_after_ms)
      }
      env {
        name  = "INTERNAL_SERVICE_ACCOUNTS"
        value = var.internal_service_accounts
      }

      # Standard port for NestJS
      ports {
        container_port = 3000
      }

      # Resource limits to control billing
      resources {
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
        # Keep CPU allocated outside requests for background job processing.
        cpu_idle = false
      }
    }
  }
}

# 2. IAM Policy: Make the API Publicly Accessible
# Without this, GCP will return a 403 to anyone who isn't logged into your GCP account.
data "google_iam_policy" "noauth" {
  binding {
    role = "roles/run.invoker"
    members = [
      "allUsers",
    ]
  }
}

# Allow public access (unauthenticated)
resource "google_cloud_run_v2_service_iam_policy" "noauth" {
  location    = google_cloud_run_v2_service.api.location
  project     = google_cloud_run_v2_service.api.project
  name        = google_cloud_run_v2_service.api.name
  policy_data = data.google_iam_policy.noauth.policy_data
}

# 3. Output the generated URL so you can hit it from your frontend
output "api_url" {
  value = google_cloud_run_v2_service.api.uri
}