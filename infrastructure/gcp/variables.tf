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

# Sizing for the voice-clone Cloud Run job, from a local run of the image with
# the real models (16 s of generated speech from a 5 s sample):
#
#   4 vCPU: 318 s per clone (343 s when Whisper transcribes the sample)
#   8 vCPU: 229 s per clone (250 s with Whisper), 1.4x faster for 2x the CPU
#   memory: 5.6 GiB peak with F5-TTS and Whisper loaded, on either
#
# Cloud Run keeps the container filesystem in memory, so the ~3 GB of models
# copied to /models at startup count against the memory limit as well: 8 GiB
# ran out (signal 9) as soon as Whisper loaded. 16 GiB is the most 4 vCPU allows.
#
# 4 vCPU is the cheaper option per clone; 8 vCPU (Cloud Run's maximum) gives
# lower latency. The job has a 3-hour task timeout, so long texts are covered.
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
  default     = 130
  description = "Fixed time per clone: execution start, model copy and load, reference prep and upload"
}

variable "voice_clone_seconds_per_char" {
  type        = number
  default     = 1.5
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
