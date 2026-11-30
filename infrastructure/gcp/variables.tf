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

variable "gcp_docker_image" {
  type        = string
  description = "The URI of the Docker image from Artifact Registry"
}

variable "environment" {
  default = "production"
}

variable "gcp_voice_inference_image" {
  type        = string
  description = "The URI of the voice-inference Docker image from Artifact Registry"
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

variable "voice_inference_model_prefix" {
  type        = string
  default     = "models/v1"
  description = "Prefix of the staged model files in the models bucket"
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
  default     = 2
  description = "Maximum number of entries in the shared voice-job-slots document"
}

variable "voice_job_republish_after_ms" {
  type        = number
  default     = 1800000
  description = "How long a queued job waits before the sweep republishes it (30 minutes)"
}
