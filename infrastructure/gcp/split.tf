# Long CPU clones split across parallel tasks (#52).
#
# The API splits a text whose single-task estimate is over
# voice_split_threshold_seconds into parts at sentence boundaries, and starts
# one execution of the voice clone job with a task per part. Each task claims
# its part in Firestore, publishes its own progress, and the task that
# finishes last joins the parts and completes the job. Slots count tasks, so
# voice_job_max_concurrent caps the CPU tasks running at once.

locals {
  api_split_env = {
    VOICE_SPLIT_MAX_PARTS         = tostring(var.voice_split_max_parts)
    VOICE_SPLIT_THRESHOLD_SECONDS = tostring(var.voice_split_threshold_seconds)
    VOICE_SPLIT_TARGET_SECONDS    = tostring(var.voice_split_target_seconds)
  }
}

variable "voice_split_max_parts" {
  type        = number
  default     = 4
  description = "Most CPU tasks one clone is split across; 1 turns splitting off"

  validation {
    condition     = var.voice_split_max_parts >= 1 && var.voice_split_max_parts <= 16 && floor(var.voice_split_max_parts) == var.voice_split_max_parts
    error_message = "voice_split_max_parts must be a whole number from 1 to 16"
  }
}

variable "voice_split_threshold_seconds" {
  type        = number
  default     = 1800
  description = "Split a clone whose single-task CPU estimate is over this"

  validation {
    condition     = var.voice_split_threshold_seconds > 0
    error_message = "voice_split_threshold_seconds must be positive"
  }
}

variable "voice_split_target_seconds" {
  type        = number
  default     = 1200
  description = "Generation time to aim for in each part"

  validation {
    condition     = var.voice_split_target_seconds > 0
    error_message = "voice_split_target_seconds must be positive"
  }
}
