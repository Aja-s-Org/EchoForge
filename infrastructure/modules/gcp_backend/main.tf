# 1. The Cloud Run Service (Your NestJS Container)
resource "google_cloud_run_v2_service" "api" {
  name     = "${var.app_name}-api"
  location = var.gcp_region

  # Cloud Run v2 handles ingress routing elegantly
  ingress = "INGRESS_TRAFFIC_ALL"

  template {
    # NEW: Tell Cloud Run to assume this specific identity!
    service_account = var.service_account_email

    # Execution is dispatched through Pub/Sub and Cloud Run jobs, so the API
    # holds no background work and can scale to zero between requests. A small
    # ceiling protects against request or push-retry floods.
    scaling {
      min_instance_count = 0
      max_instance_count = 3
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
        name  = "VOICE_SAMPLE_MAX_BYTES"
        value = tostring(var.voice_sample_max_bytes)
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
        # Firestore TTL and the samples bucket lifecycle handle retention;
        # an in-process setInterval would be throttled with cpu_idle = true.
        name  = "VOICE_CLEANUP_ENABLED"
        value = "false"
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
        name  = "VOICE_JOB_DEADLINE_SECONDS"
        value = tostring(var.voice_job_deadline_seconds)
      }
      env {
        name  = "VOICE_CLONE_STARTUP_SECONDS"
        value = tostring(var.voice_clone_startup_seconds)
      }
      env {
        name  = "VOICE_CLONE_SECONDS_PER_CHAR"
        value = tostring(var.voice_clone_seconds_per_char)
      }
      env {
        name  = "VOICE_CLONE_TRANSCRIBE_SECONDS"
        value = tostring(var.voice_clone_transcribe_seconds)
      }
      env {
        name  = "INTERNAL_SERVICE_ACCOUNTS"
        value = var.internal_service_accounts
      }

      # Web sessions (#58). Cloud Run resolves both secrets through the API
      # service account's secretAccessor grant; the container only sees plain
      # environment variables. Turnstile is mounted only when a version exists.
      env {
        name = "WEB_SESSION_SIGNING_KEY"
        value_source {
          secret_key_ref {
            secret  = var.web_session_signing_key_secret_id
            version = "latest"
          }
        }
      }
      dynamic "env" {
        for_each = var.turnstile_secret_key_secret_id == "" ? [] : [var.turnstile_secret_key_secret_id]
        content {
          name = "TURNSTILE_SECRET_KEY"
          value_source {
            secret_key_ref {
              secret  = env.value
              version = "latest"
            }
          }
        }
      }
      env {
        name  = "WEB_SESSION_REQUIRE_TURNSTILE"
        value = tostring(var.web_session_require_turnstile)
      }
      env {
        name = "ECHOFORGE_API_KEYS"
        value_source {
          secret_key_ref {
            secret  = var.api_keys_secret_id
            version = "latest"
          }
        }
      }
      env {
        name  = "TRUST_PROXY_HOPS"
        value = tostring(var.trust_proxy_hops)
      }
      env {
        name  = "WEB_SESSION_TTL_SECONDS"
        value = tostring(var.web_session_ttl_seconds)
      }
      env {
        name  = "WEB_SESSION_MAX_AGE_SECONDS"
        value = tostring(var.web_session_max_age_seconds)
      }
      env {
        name  = "WEB_SESSION_REFRESH_GRACE_SECONDS"
        value = tostring(var.web_session_refresh_grace_seconds)
      }
      env {
        name  = "WEB_SESSION_MAX_ACTIVE_JOBS"
        value = tostring(var.web_session_max_active_jobs)
      }
      env {
        name  = "WEB_SESSION_MAX_CLONES_PER_HOUR"
        value = tostring(var.web_session_max_clones_per_hour)
      }
      env {
        name  = "WEB_SESSION_MAX_CREATES_PER_IP_PER_HOUR"
        value = tostring(var.web_session_max_creates_per_ip_per_hour)
      }

      # Optional settings, such as GPU routing (#52). Last, so adding or
      # removing them doesn't reorder the variables above.
      dynamic "env" {
        for_each = var.extra_env
        content {
          name  = env.key
          value = env.value
        }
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
        # CPU is throttled between requests; cloned work runs in Cloud Run jobs.
        cpu_idle = true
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