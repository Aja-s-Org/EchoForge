variable "app_name" {
  default = "echoforge-gcp-backend"
}

variable "bucket_name" {
  type        = string
  description = "The name of the bucket where voice samples are stored"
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

variable "voice_inference_url" {
  type        = string
  description = "Base URL of the voice inference service the API sends clone jobs to"
}

variable "voice_inference_timeout_seconds" {
  type        = number
  description = "How long the API waits for one clone; matches the inference service's request timeout"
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
