variable "app_name" {
  default = "echoforge-gcp-backend"
}

variable "bucket_name" {
  type        = string
  description = "The name of the bucket where voice samples are stored"
}

variable "voice_sample_max_bytes" {
  type        = number
  description = "Maximum voice sample size for presigned uploads and clone checks"
}

variable "docker_image" {
  type        = string
  description = "The URI of the Docker image (e.g. from Artifact Registry)"
}

variable "service_account_email" {
  type        = string
  description = "The service account email to run the Cloud Run container"
}

variable "gcp_region" {
  type        = string
  description = "The GCP region where Cloud Run resources are deployed"
}

variable "firestore_collection" {
  type        = string
  default     = "voice-jobs"
  description = "Firestore collection holding voice job documents"
}

variable "voice_job_ttl_days" {
  type        = number
  default     = 1
  description = "Retention passed to the API; Firestore TTL deletes expired documents"
}

variable "gcp_project_id" {
  type        = string
  description = "Project used for Pub/Sub publish and Cloud Run job execution"
}

variable "clone_jobs_topic" {
  type        = string
  description = "Pub/Sub topic carrying { jobId } messages for the dispatcher"
}

variable "voice_clone_job_name" {
  type        = string
  description = "Cloud Run job launched with JOB_ID set by the dispatcher"
}

variable "internal_service_accounts" {
  type        = string
  description = "Comma-separated OIDC service accounts allowed on /internal routes"
}

variable "voice_job_max_concurrent" {
  type        = number
  default     = 2
  description = "Maximum concurrent voice clone executions from the shared slots document"
}

variable "voice_job_republish_after_ms" {
  type        = number
  default     = 1800000
  description = "How long a queued job waits before the sweep republishes it"
}

variable "voice_job_deadline_seconds" {
  type        = number
  description = "Seconds a clone may run before the worker reports a timeout"
}

variable "voice_clone_startup_seconds" {
  type        = number
  description = "Fixed per-clone time used for estimatedTime and the length check"
}

variable "voice_clone_seconds_per_char" {
  type        = number
  description = "Generation seconds per character used for estimatedTime and the length check"
}

variable "voice_clone_transcribe_seconds" {
  type        = number
  description = "Extra seconds when Whisper transcribes the sample"
}

variable "extra_env" {
  type        = map(string)
  default     = {}
  description = "Additional environment variables for the API, such as GPU routing settings (#52)"
}

# Web sessions (#58): Secret Manager IDs are injected as plain env vars by
# Cloud Run; the limits are ordinary env values consumed by the API.
variable "web_session_signing_key_secret_id" {
  type        = string
  description = "Secret Manager secret holding WEB_SESSION_SIGNING_KEY"
}

variable "turnstile_secret_key_secret_id" {
  type        = string
  default     = ""
  description = "Secret Manager secret holding TURNSTILE_SECRET_KEY; empty omits the env var (local dev / no version created)"
}

variable "web_session_require_turnstile" {
  type        = bool
  default     = true
  description = "WEB_SESSION_REQUIRE_TURNSTILE: refuse to create web sessions when no Turnstile secret is mounted"
}

variable "api_keys_secret_id" {
  type        = string
  description = "Secret Manager secret holding ECHOFORGE_API_KEYS, the comma-separated accepted API keys"
}

variable "trust_proxy_hops" {
  type        = number
  default     = 1
  description = "Proxies in front of the API that append X-Forwarded-For (TRUST_PROXY_HOPS)"
}

variable "web_session_max_age_seconds" {
  type        = number
  default     = 604800
  description = "Longest a web session can be refreshed before the tab must start a new one"
}

variable "web_session_ttl_seconds" {
  type        = number
  default     = 43200
  description = "Lifetime of a browser web-session token in seconds"
}

variable "web_session_refresh_grace_seconds" {
  type        = number
  default     = 3600
  description = "Seconds after expiry during which a web-session token can still be refreshed"
}

variable "web_session_max_active_jobs" {
  type        = number
  default     = 2
  description = "Maximum queued or running jobs per browser web session"
}

variable "web_session_max_clones_per_hour" {
  type        = number
  default     = 10
  description = "Maximum clone requests per browser web session per hour"
}

variable "web_session_max_creates_per_ip_per_hour" {
  type        = number
  default     = 20
  description = "Maximum web sessions created per client IP per hour"
}
