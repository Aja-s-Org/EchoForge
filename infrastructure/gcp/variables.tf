variable "app_name" {
  default = "echoforge-gcp-backend"
}

variable "gcp_project_id" {
  type = string
}

variable "gcp_region" {
  type    = string
  default = "us-central1"
}

variable "environment" {
  default = "production"
}

# Both images are deployed with the same tag. Cloud Build passes the release
# tag (#50); a manual plan or apply has to name the deployed release too, e.g.
# `-var image_tag=v0.1.0-alpha.1`, so it can't roll the services back to an
# unpinned image.
variable "image_tag" {
  type        = string
  description = "Release tag of the backend-api and voice-inference images in Artifact Registry"

  validation {
    condition     = can(regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$", var.image_tag)) && var.image_tag != "latest"
    error_message = "image_tag must be a release tag (or commit SHA) pushed by Cloud Build, not latest"
  }
}

variable "artifact_registry_repository" {
  type        = string
  default     = "echoforge-repo"
  description = "Docker repository in Artifact Registry holding both images"
}

variable "github_repository" {
  type        = string
  default     = "Aja-s-Org/EchoForge"
  description = "owner/name of the GitHub repository Cloud Build deploys from"
}

variable "cloudbuild_github_connection" {
  type        = string
  default     = ""
  description = "Name of the Cloud Build (2nd gen) GitHub connection in gcp_region. Empty until the one-time console step in README.md is done; no trigger exists without it"
}

variable "release_tag_pattern" {
  type        = string
  default     = "^v[0-9]+[.][0-9]+[.][0-9]+(-[0-9A-Za-z.]+)?$"
  description = "Tags that trigger a deploy (the release job tags vX.Y.Z and vX.Y.Z-alpha.N)"
}

variable "voice_sample_max_bytes" {
  type        = number
  default     = 52428800
  description = "Maximum voice sample size shared by signed uploads, the API check and the Cloud Run job"

  validation {
    condition     = var.voice_sample_max_bytes > 0
    error_message = "voice_sample_max_bytes must be positive"
  }
}

variable "cors_origins" {
  type        = list(string)
  default     = ["http://localhost:4200"]
  description = "Browser origins allowed to use presigned sample uploads and result downloads"
}

# Sizing for the voice-clone Cloud Run job, measured on GCP (#35, see the
# README sizing section): F5-TTS generates at about 20x real time on 4 vCPU,
# 1.85-1.91 s per character of text, so a 4883-character clone took 2 h 34 min.
# Peak memory was 5.1-5.6 GiB with a sample transcript. Locally, 8 vCPU was
# 1.4x faster than 4 vCPU for 2x the CPU.
#
# Cloud Run keeps the container filesystem in memory, so the ~3 GB of models
# copied to /models at startup count against the memory limit as well: 8 GiB
# ran out (signal 9) as soon as Whisper loaded. 16 GiB is the most 4 vCPU allows.
#
# 4 vCPU is the cheaper option per clone; 8 vCPU (Cloud Run's maximum) gives
# lower latency. Texts that would not finish before the 3-hour task timeout
# are rejected by the API (voice_clone_* variables below).
variable "voice_inference_cpu" {
  type    = string
  default = "4"
}

variable "voice_inference_memory" {
  type    = string
  default = "16Gi"
}

variable "firestore_collection" {
  type        = string
  default     = "voice-jobs"
  description = "Firestore collection holding voice job documents"
}

variable "voice_job_ttl_days" {
  type        = number
  default     = 1
  description = "Retention for voice job documents; matches the samples bucket lifecycle"
}

variable "voice_job_task_timeout_seconds" {
  type        = number
  default     = 10800
  description = "Cloud Run job task timeout (3 hours)"
}

variable "voice_job_deadline_margin_seconds" {
  type        = number
  default     = 300
  description = "How long before the task timeout the worker stops itself and reports a timeout failure (#35)"

  validation {
    condition     = var.voice_job_deadline_margin_seconds > 0
    error_message = "voice_job_deadline_margin_seconds must be positive"
  }
}

# Clone duration model used by the API for estimatedTime and to reject texts
# that cannot finish before the worker's deadline. Measured on the deployed
# 4 vCPU / 16 GiB job (#35); see the sizing section of README.md.
variable "voice_clone_startup_seconds" {
  type        = number
  default     = 210
  description = "Fixed time per clone: execution start, model copy and load, reference prep and upload"
}

variable "voice_clone_seconds_per_char" {
  type        = number
  default     = 1.9
  description = "F5-TTS generation seconds per character of text on the job's CPU"
}

variable "voice_clone_transcribe_seconds" {
  type        = number
  default     = 40
  description = "Extra time when a request has no sampleTranscript and Whisper transcribes the sample"
}

variable "voice_job_max_concurrent" {
  type        = number
  default     = 4
  description = "Most CPU tasks running at once; a split clone holds a slot per part (#52)"
}

variable "voice_job_republish_after_ms" {
  type        = number
  default     = 1800000
  description = "How long a queued job waits before the sweep republishes it (30 minutes)"
}

# Long clones on a Vertex AI L4 endpoint (#52). Off by default: with
# voice_gpu_enabled = false nothing GPU-related exists and every clone runs on
# the CPU job. The endpoint itself is created by scripts/vertex-gpu-endpoint.sh
# (scale to zero is Preview and the google provider can't set it); that script
# prints the predict URL for voice_gpu_predict_url.
variable "voice_gpu_enabled" {
  type        = bool
  default     = false
  description = "Route clones whose CPU estimate is over voice_gpu_threshold_seconds to the Vertex AI GPU endpoint"
}

variable "voice_gpu_predict_url" {
  type        = string
  default     = ""
  description = "The GPU endpoint's dedicated predict URL, printed by scripts/vertex-gpu-endpoint.sh"

  validation {
    condition     = var.voice_gpu_predict_url == "" || can(regex("^https://[^/]+[.]prediction[.]vertexai[.]goog/v1/projects/[^/]+/locations/[^/]+/endpoints/[0-9]+:predict$", var.voice_gpu_predict_url))
    error_message = "voice_gpu_predict_url must be a dedicated endpoint predict URL"
  }
}

variable "voice_gpu_threshold_seconds" {
  type        = number
  default     = 1800
  description = "Clones whose CPU estimate is over this run on the GPU (30 minutes, about 840 characters)"
}

# GPU time model: placeholders until the #52 measurements replace them.
variable "voice_gpu_startup_seconds" {
  type        = number
  default     = 600
  description = "Fixed GPU time per clone: job start, endpoint scale-up from zero, reference prep and upload"
}

variable "voice_gpu_seconds_per_char" {
  type        = number
  default     = 0.05
  description = "F5-TTS generation seconds per character on one L4"
}

variable "voice_gpu_transcribe_seconds" {
  type        = number
  default     = 10
  description = "Extra GPU time when Whisper transcribes the sample"
}

variable "voice_gpu_max_concurrent" {
  type        = number
  default     = 1
  description = "GPU clones at once. Vertex scales on utilisation, not queued requests, so keep it at the endpoint's max replicas"
}

variable "voice_gpu_scaleup_timeout_seconds" {
  type        = number
  default     = 900
  description = "How long the job waits for the endpoint to scale up from zero before failing"
}

# Browser web sessions (#58). The two secret values are not root variables:
# the signing key is generated by random_password in secrets.tf and the
# optional Turnstile key is the sensitive variable at the end of this block.
variable "web_session_ttl_seconds" {
  type        = number
  default     = 43200
  description = "Lifetime of a browser web-session token (12 hours)"

  validation {
    condition     = var.web_session_ttl_seconds > 0
    error_message = "web_session_ttl_seconds must be positive"
  }
}

variable "web_session_refresh_grace_seconds" {
  type        = number
  default     = 3600
  description = "How long after expiry a web-session token may still be refreshed (1 hour)"

  validation {
    condition     = var.web_session_refresh_grace_seconds >= 0
    error_message = "web_session_refresh_grace_seconds must not be negative"
  }
}

variable "web_session_max_active_jobs" {
  type        = number
  default     = 2
  description = "Maximum queued or running jobs per browser web session"

  validation {
    condition     = var.web_session_max_active_jobs > 0 && floor(var.web_session_max_active_jobs) == var.web_session_max_active_jobs
    error_message = "web_session_max_active_jobs must be a positive whole number"
  }
}

variable "web_session_max_clones_per_hour" {
  type        = number
  default     = 10
  description = "Maximum clone requests per browser web session in one hour"

  validation {
    condition     = var.web_session_max_clones_per_hour > 0 && floor(var.web_session_max_clones_per_hour) == var.web_session_max_clones_per_hour
    error_message = "web_session_max_clones_per_hour must be a positive whole number"
  }
}

variable "web_session_max_creates_per_ip_per_hour" {
  type        = number
  default     = 20
  description = "Maximum web sessions created per client IP in one hour"

  validation {
    condition     = var.web_session_max_creates_per_ip_per_hour > 0 && floor(var.web_session_max_creates_per_ip_per_hour) == var.web_session_max_creates_per_ip_per_hour
    error_message = "web_session_max_creates_per_ip_per_hour must be a positive whole number"
  }
}

variable "web_session_max_age_seconds" {
  type        = number
  default     = 604800
  description = "Longest a browser web session can be kept alive by refreshing (7 days); afterwards the tab starts a new session"

  validation {
    condition     = var.web_session_max_age_seconds > 0 && floor(var.web_session_max_age_seconds) == var.web_session_max_age_seconds
    error_message = "web_session_max_age_seconds must be a positive whole number"
  }
}

variable "web_session_require_turnstile" {
  type        = bool
  default     = true
  description = "Refuse to create web sessions without a Turnstile check. Set false to run without a bot check (alpha); per-IP and per-session limits and voice_job_max_concurrent still apply"
}

variable "turnstile_enabled" {
  type        = bool
  default     = false
  description = "Mount TURNSTILE_SECRET_KEY from Secret Manager. Set true only after adding a version to the <app>-turnstile-secret-key secret; until then the API refuses to create web sessions"
}

variable "api_trust_proxy_hops" {
  type        = number
  default     = 1
  description = "Proxies in front of the API that append X-Forwarded-For: 1 for Cloud Run alone, 2 when Firebase Hosting rewrites to it. Used to find the client IP for per-IP limits"

  validation {
    condition     = var.api_trust_proxy_hops >= 0 && var.api_trust_proxy_hops <= 10 && floor(var.api_trust_proxy_hops) == var.api_trust_proxy_hops
    error_message = "api_trust_proxy_hops must be a whole number from 0 to 10"
  }
}
