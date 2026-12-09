variable "app_name" {
  type        = string
  default     = "echoforge"
  description = "Prefix for AWS resources. Lowercase letters, digits and hyphens"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,20}$", var.app_name))
    error_message = "app_name must start with a lowercase letter and contain only lowercase letters, digits and hyphens"
  }
}

variable "environment" {
  type        = string
  default     = "production"
  description = "Environment tag applied to every resource"
}

variable "aws_region" {
  type        = string
  default     = "us-west-2"
  description = "AWS region for every resource. us-west-2 offers g6 (NVIDIA L4) capacity for GPU clones (#73); the S3 backend in versions.tf has the same value"

  validation {
    condition     = can(regex("^[a-z]{2}(-gov)?-[a-z]+-[0-9]+$", var.aws_region))
    error_message = "aws_region must look like us-west-2 or us-gov-west-1"
  }
}

variable "availability_zones" {
  type        = list(string)
  default     = []
  description = "Two availability zones. Empty uses <aws_region>a and <aws_region>b"

  validation {
    condition = length(var.availability_zones) == 0 || (
      length(var.availability_zones) == 2 &&
      alltrue([for az in var.availability_zones : startswith(az, var.aws_region)])
    )
    error_message = "availability_zones must be empty or exactly two zones in aws_region"
  }
}

variable "vpc_cidr" {
  type        = string
  default     = "10.20.0.0/16"
  description = "CIDR for the dedicated VPC. Each public subnet is a /24"

  validation {
    condition     = can(cidrsubnet(var.vpc_cidr, 8, 1))
    error_message = "vpc_cidr must be a valid CIDR block large enough for two /24 subnets"
  }
}

variable "state_bucket_name" {
  type        = string
  default     = "echoforge-aws-tfstate-bf08ed2d"
  description = "Terraform state bucket. Must match the backend block in versions.tf and bootstrap/"

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$", var.state_bucket_name))
    error_message = "state_bucket_name must be a valid S3 bucket name"
  }
}

variable "ecr_release_images_to_keep" {
  type        = number
  default     = 3
  description = "Images kept per ECR repository: the newest N built by the release workflow (inputs-<hash> tags, #143), and the newest N with a v* release tag. New images carry v* tags too, so images from before #143 (v* tags only) expire once N newer v*-tagged images of any kind exist; inputs-* images are only expired by the first rule. Each GPU image is several GB, so keep only enough to roll back a few image changes"

  validation {
    condition     = var.ecr_release_images_to_keep > 0 && floor(var.ecr_release_images_to_keep) == var.ecr_release_images_to_keep
    error_message = "ecr_release_images_to_keep must be a positive whole number"
  }
}

variable "github_repository" {
  type        = string
  default     = "Aja-s-Org/EchoForge"
  description = "owner/name of the only repository allowed to assume the deploy role"

  validation {
    condition     = can(regex("^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$", var.github_repository))
    error_message = "github_repository must be owner/name"
  }
}

variable "github_deploy_refs" {
  type        = list(string)
  default     = ["ref:refs/tags/v*"]
  description = "Suffixes of the GitHub OIDC sub claim allowed to assume the deploy role. The default limits it to release tags pushed by the repository in github_repository. Use e.g. environment:release if the release workflow uses a GitHub environment"

  validation {
    condition     = length(var.github_deploy_refs) > 0 && alltrue([for ref in var.github_deploy_refs : can(regex("^(ref:refs/|environment:)", ref))])
    error_message = "github_deploy_refs must contain ref:refs/... or environment:... entries"
  }
}

variable "monthly_budget_usd" {
  type        = number
  default     = 50
  description = "Monthly AWS Budget limit in USD. It covers the whole account, so other projects count too"

  validation {
    condition     = var.monthly_budget_usd > 0
    error_message = "monthly_budget_usd must be positive"
  }
}

variable "budget_alert_email" {
  type        = string
  description = "Address AWS emails when the monthly budget is exceeded. AWS sends a confirmation link the first time"
  # Plans run in public GitHub Actions logs (#80).
  sensitive = true

  validation {
    condition     = can(regex("^[^@[:space:]]+@[^@[:space:]]+[.][^@[:space:]]+$", var.budget_alert_email))
    error_message = "budget_alert_email must be a valid email address"
  }
}

variable "log_retention_days" {
  type        = number
  default     = 14
  description = "CloudWatch Logs retention for the API and clone workers"

  validation {
    condition = contains([
      1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653,
    ], var.log_retention_days)
    error_message = "log_retention_days must be one of the retention values CloudWatch Logs supports"
  }
}

variable "cors_origins" {
  type        = list(string)
  default     = ["http://localhost:4200"]
  description = "Extra browser origins allowed to upload samples to and download results from the samples bucket. The CloudFront domain and any web custom domain are added automatically (#79)"

  validation {
    condition     = length(var.cors_origins) > 0 && alltrue([for origin in var.cors_origins : can(regex("^https?://[^/*]+$", origin))])
    error_message = "cors_origins must be origins like https://example.com, with no path or wildcard"
  }
}

variable "clone_jobs_retry_seconds" {
  type        = number
  default     = 60
  description = "Visibility timeout of the clone-jobs queue: how long a job at the concurrency cap waits before it is offered again. Must be at least the API Lambda's timeout (#78)"

  validation {
    condition     = var.clone_jobs_retry_seconds >= 30 && var.clone_jobs_retry_seconds <= 900
    error_message = "clone_jobs_retry_seconds must be between 30 and 900"
  }
}

variable "clone_jobs_max_receives" {
  type        = number
  default     = 60
  description = "Deliveries of a clone-jobs message before it moves to the dead-letter queue. With the default retry delay, about an hour at the cap; the sweep republishes jobs still queued after that"

  validation {
    condition     = var.clone_jobs_max_receives >= 1 && var.clone_jobs_max_receives <= 1000 && floor(var.clone_jobs_max_receives) == var.clone_jobs_max_receives
    error_message = "clone_jobs_max_receives must be a whole number from 1 to 1000"
  }
}

variable "sweep_schedule_enabled" {
  type        = bool
  default     = true
  description = "Run the job sweep every minute (#78). Disable only while debugging."
}

variable "voice_inference_image_tag" {
  type        = string
  description = "Tag of the voice-inference (CPU) image in ECR. The release workflow sets the image's inputs-<hash> tag (#143); repositories are immutable so :latest cannot be updated."

  validation {
    condition     = length(trimspace(var.voice_inference_image_tag)) > 0 && can(regex("^[A-Za-z0-9_.-]+$", var.voice_inference_image_tag))
    error_message = "voice_inference_image_tag must be a non-empty image tag (for example inputs-<hash> or a v* release tag)"
  }
}

variable "voice_inference_gpu_image_tag" {
  type        = string
  default     = null
  description = "Tag of the voice-inference-gpu image in ECR. The release workflow sets the image's inputs-<hash> tag (#143), which differs from the CPU image's. Null uses voice_inference_image_tag, which works for v* release tags: every release tags both images."

  validation {
    condition     = var.voice_inference_gpu_image_tag == null ? true : (length(trimspace(var.voice_inference_gpu_image_tag)) > 0 && can(regex("^[A-Za-z0-9_.-]+$", var.voice_inference_gpu_image_tag)))
    error_message = "voice_inference_gpu_image_tag must be null or a non-empty image tag (for example inputs-<hash> or a v* release tag)"
  }
}

variable "voice_cpu_architecture" {
  type        = string
  default     = "ARM64"
  description = "CPU architecture of the Fargate clone task: ARM64 (Graviton) or X86_64. Graviton generates 11-19% slower but costs 20% less per hour, so clones cost 6-15% less (#112). The release workflow builds the voice-inference image for both."

  validation {
    condition     = contains(["X86_64", "ARM64"], var.voice_cpu_architecture)
    error_message = "voice_cpu_architecture must be X86_64 or ARM64"
  }
}

variable "voice_clone_startup_seconds" {
  type        = number
  default     = 110
  description = "Routing estimate: seconds from dispatch until a Fargate CPU clone starts generating, measured on Graviton (#112) and still covering Chatterbox (#158)."

  validation {
    condition     = var.voice_clone_startup_seconds > 0
    error_message = "voice_clone_startup_seconds must be positive"
  }
}

variable "voice_clone_seconds_per_char" {
  type        = number
  default     = 0.45
  description = "Routing estimate: Fargate CPU generation seconds per character, measured with Chatterbox on Graviton (#158): the slowest chunk, about 30% over the average."

  validation {
    condition     = var.voice_clone_seconds_per_char > 0
    error_message = "voice_clone_seconds_per_char must be positive"
  }
}

variable "voice_enhance_startup_seconds" {
  type        = number
  default     = 90
  description = "Voice enhancement estimate (#162): fixed seconds per job for the Fargate task to start, copy and load the 8 MB DeepFilterNet3 model, and make its slower first call. Measured at up to about 80 s on Fargate Graviton (#167, docs/performance/enhancement.md); the default adds 10 s."

  validation {
    condition     = var.voice_enhance_startup_seconds > 0
    error_message = "voice_enhance_startup_seconds must be positive"
  }
}

variable "voice_enhance_denoise_seconds_per_second" {
  type        = number
  default     = 0.075
  description = "Voice enhancement estimate (#162): processing seconds per second of recording for mode denoise on the 4 vCPU Fargate Graviton task, including encoding and uploading the result. Measured at 0.045-0.047 on Graviton3 and 0.065 on Graviton2 (#167, docs/performance/enhancement.md); the default is the slower rate plus 15%."

  validation {
    condition     = var.voice_enhance_denoise_seconds_per_second > 0
    error_message = "voice_enhance_denoise_seconds_per_second must be positive"
  }
}

variable "voice_enhance_strong_denoise_seconds_per_second" {
  type        = number
  default     = 1.2
  description = "Voice enhancement estimate (#168): processing seconds per second of recording for mode strong_denoise (MossFormer2_SE_48K) on the 4 vCPU Fargate Graviton task. Conservative default until benchmarked on Graviton/T4 (docs/performance/enhancement.md)."

  validation {
    condition     = var.voice_enhance_strong_denoise_seconds_per_second > 0
    error_message = "voice_enhance_strong_denoise_seconds_per_second must be positive"
  }
}

variable "voice_enhance_strong_denoise_max_processing_seconds" {
  type        = number
  default     = 600
  description = "Voice enhancement estimate (#168): per-mode processing cap for strong_denoise. At the conservative 1.2 seconds per second default, this allows 500 seconds (8 min 20 s) of input, plus shared startup. Tune after target-hardware benchmarking."

  validation {
    condition     = var.voice_enhance_strong_denoise_max_processing_seconds > 0
    error_message = "voice_enhance_strong_denoise_max_processing_seconds must be positive"
  }
}

variable "voice_enhance_max_processing_seconds" {
  type        = number
  default     = 270
  description = "Voice enhancement (#162): the shared processing budget per job. Denoise uses this cap; strong_denoise (#168), remove_music (#169) and restore (#170) use their per-mode caps when configured. Two hours of denoise measured at 4.4 GB of the 16 GiB task (#167), so 540 allows two hours where uploads that long are expected."

  validation {
    condition     = var.voice_enhance_max_processing_seconds > 0
    error_message = "voice_enhance_max_processing_seconds must be positive"
  }
}

variable "voice_enhance_denoise_credit_rate" {
  type        = number
  default     = 0.25
  description = "Voice enhancement (#162): credit seconds charged per second of recording for mode denoise. 0.25 charges 15 credit seconds per minute of recording."

  validation {
    condition     = var.voice_enhance_denoise_credit_rate > 0
    error_message = "voice_enhance_denoise_credit_rate must be positive"
  }
}

variable "voice_enhance_remove_music_seconds_per_second" {
  type        = number
  default     = 7
  description = "Voice enhancement estimate (#169): processing seconds per second of recording for mode remove_music (Mel-Band RoFormer) on the 4 vCPU Fargate Graviton task, including encoding and uploading the result. Measured at 4.2-4.8 on Graviton3 (docs/performance/enhancement.md); Graviton2 was not measured, so the default allows 1.4 times the Graviton3 rate plus 15%."

  validation {
    condition     = var.voice_enhance_remove_music_seconds_per_second > 0
    error_message = "voice_enhance_remove_music_seconds_per_second must be positive"
  }
}

variable "voice_enhance_remove_music_max_processing_seconds" {
  type        = number
  default     = 2100
  description = "Voice enhancement (#169): the most processing time one remove_music job is planned for, in place of voice_enhance_max_processing_seconds. The longest recording accepted is this divided by voice_enhance_remove_music_seconds_per_second: five minutes with the defaults. Memory stays at about 2.5 GB however long the recording is."

  validation {
    condition     = var.voice_enhance_remove_music_max_processing_seconds > 0
    error_message = "voice_enhance_remove_music_max_processing_seconds must be positive"
  }
}

variable "voice_enhance_remove_music_credit_rate" {
  type        = number
  default     = 1
  description = "Voice enhancement (#169): credit seconds charged per second of recording for mode remove_music. 1 charges a minute of credits per minute of recording."

  validation {
    condition     = var.voice_enhance_remove_music_credit_rate > 0
    error_message = "voice_enhance_remove_music_credit_rate must be positive"
  }
}

variable "voice_enhance_strong_denoise_credit_rate" {
  type        = number
  default     = 1.0
  description = "Voice enhancement (#168): credit seconds charged per second of recording for mode strong_denoise (MossFormer2_SE_48K). Higher than denoise because the model is much heavier; tune after RTF/cost measurement."

  validation {
    condition     = var.voice_enhance_strong_denoise_credit_rate > 0
    error_message = "voice_enhance_strong_denoise_credit_rate must be positive"
  }
}

variable "voice_enhance_restore_seconds_per_second" {
  type        = number
  default     = 16
  description = "Voice enhancement estimate (#170): processing seconds per second for restore (Resemble Enhance). Local 4-thread WSL RTF was 9.612; 16 allows for Graviton running about 1.45 times slower (as #169 measured) plus 15%. Deployed Graviton and T4 remain unmeasured."

  validation {
    condition     = var.voice_enhance_restore_seconds_per_second > 0
    error_message = "voice_enhance_restore_seconds_per_second must be positive"
  }
}

variable "voice_enhance_restore_max_processing_seconds" {
  type        = number
  default     = 2400
  description = "Voice enhancement estimate (#170): per-mode processing cap for restore. At the conservative 16 seconds per second default, 2,400 s permits 150 s of input, plus shared startup."

  validation {
    condition     = var.voice_enhance_restore_max_processing_seconds > 0
    error_message = "voice_enhance_restore_max_processing_seconds must be positive"
  }
}

variable "voice_enhance_restore_credit_rate" {
  type        = number
  default     = 1
  description = "Voice enhancement (#170): credit seconds charged per second of restore input. One credits a minute of recording as one minute."

  validation {
    condition     = var.voice_enhance_restore_credit_rate > 0
    error_message = "voice_enhance_restore_credit_rate must be positive"
  }
}

variable "voice_enhance_gpu_startup_seconds" {
  type        = number
  default     = 280
  description = "Voice enhancement (#186): GPU task startup estimate including the cold start, in seconds. Used for GPU-routed enhancement jobs."

  validation {
    condition     = var.voice_enhance_gpu_startup_seconds > 0
    error_message = "voice_enhance_gpu_startup_seconds must be positive"
  }
}

variable "voice_enhance_gpu_threshold_seconds" {
  type        = number
  default     = 0
  description = "Voice enhancement (#186): CPU estimate above which a heavy mode routes to the GPU. 0 uses voice_gpu_threshold_seconds. Routing is on only when voice_gpu_enabled is."

  validation {
    condition     = var.voice_enhance_gpu_threshold_seconds >= 0
    error_message = "voice_enhance_gpu_threshold_seconds must be non-negative"
  }
}

variable "voice_enhance_strong_denoise_gpu_seconds_per_second" {
  type        = number
  default     = 0.025
  description = "Voice enhancement (#186): GPU processing seconds per second for strong_denoise."

  validation {
    condition     = var.voice_enhance_strong_denoise_gpu_seconds_per_second > 0
    error_message = "voice_enhance_strong_denoise_gpu_seconds_per_second must be positive"
  }
}

variable "voice_enhance_strong_denoise_gpu_max_processing_seconds" {
  type        = number
  default     = 180
  description = "Voice enhancement (#186): per-mode GPU processing cap for strong_denoise."

  validation {
    condition     = var.voice_enhance_strong_denoise_gpu_max_processing_seconds > 0
    error_message = "voice_enhance_strong_denoise_gpu_max_processing_seconds must be positive"
  }
}

variable "voice_enhance_remove_music_gpu_seconds_per_second" {
  type        = number
  default     = 0.12
  description = "Voice enhancement (#186): GPU processing seconds per second for remove_music."

  validation {
    condition     = var.voice_enhance_remove_music_gpu_seconds_per_second > 0
    error_message = "voice_enhance_remove_music_gpu_seconds_per_second must be positive"
  }
}

variable "voice_enhance_remove_music_gpu_max_processing_seconds" {
  type        = number
  default     = 864
  description = "Voice enhancement (#186): per-mode GPU processing cap for remove_music."

  validation {
    condition     = var.voice_enhance_remove_music_gpu_max_processing_seconds > 0
    error_message = "voice_enhance_remove_music_gpu_max_processing_seconds must be positive"
  }
}

variable "voice_enhance_restore_gpu_seconds_per_second" {
  type        = number
  default     = 0.34
  description = "Voice enhancement (#186): GPU processing seconds per second for restore."

  validation {
    condition     = var.voice_enhance_restore_gpu_seconds_per_second > 0
    error_message = "voice_enhance_restore_gpu_seconds_per_second must be positive"
  }
}

variable "voice_enhance_restore_gpu_max_processing_seconds" {
  type        = number
  default     = 2450
  description = "Voice enhancement (#186): per-mode GPU processing cap for restore."

  validation {
    condition     = var.voice_enhance_restore_gpu_max_processing_seconds > 0
    error_message = "voice_enhance_restore_gpu_max_processing_seconds must be positive"
  }
}

variable "backend_api_image_tag" {
  type        = string
  description = "Tag of the backend-api image in ECR. The release workflow sets the image's inputs-<hash> tag (#143); repositories are immutable so :latest cannot be updated."

  validation {
    condition     = length(trimspace(var.backend_api_image_tag)) > 0 && can(regex("^[A-Za-z0-9_.-]+$", var.backend_api_image_tag))
    error_message = "backend_api_image_tag must be a non-empty image tag (for example inputs-<hash> or a v* release tag)"
  }
}

variable "api_lambda_timeout_seconds" {
  type        = number
  default     = 60
  description = "API Lambda timeout. Must be <= clone_jobs_retry_seconds so a timed-out dispatch is retried by SQS visibility."

  validation {
    condition     = var.api_lambda_timeout_seconds >= 10 && var.api_lambda_timeout_seconds <= 900
    error_message = "api_lambda_timeout_seconds must be between 10 and 900"
  }
}

variable "api_lambda_memory_mb" {
  type        = number
  default     = 1024
  description = "Memory for the API Lambda"

  validation {
    condition     = var.api_lambda_memory_mb >= 256 && var.api_lambda_memory_mb <= 10240
    error_message = "api_lambda_memory_mb must be between 256 and 10240"
  }
}

variable "voice_sample_max_bytes" {
  type        = number
  default     = 52428800
  description = "Maximum voice sample upload size, shared by signed upload policy, API check, and worker"

  validation {
    condition     = var.voice_sample_max_bytes > 0 && floor(var.voice_sample_max_bytes) == var.voice_sample_max_bytes
    error_message = "voice_sample_max_bytes must be a positive whole number"
  }
}

variable "voice_gpu_enabled" {
  type        = bool
  default     = false
  description = "Create an ECS GPU capacity provider and enable cost-based GPU routing (#73). GPU remains off unless explicitly enabled."
}

variable "voice_gpu_threshold_seconds" {
  type        = number
  default     = 4500
  description = "Route clones whose single-task CPU estimate exceeds this to the GPU. The F5-TTS cost break-even of one cold g4dn.xlarge clone against Graviton Fargate (#73, #112); at Chatterbox's CPU rate no text of up to 5,000 characters reaches it (#158)."

  validation {
    condition     = var.voice_gpu_threshold_seconds > 0
    error_message = "voice_gpu_threshold_seconds must be positive"
  }
}

variable "voice_gpu_startup_seconds" {
  type        = number
  default     = 370
  description = "Cold GPU start: instance launch, task start and model load. Measured 320-370 s on g4dn.xlarge (#73)."

  validation {
    condition     = var.voice_gpu_startup_seconds > 0
    error_message = "voice_gpu_startup_seconds must be positive"
  }
}

variable "voice_gpu_seconds_per_char" {
  type        = number
  default     = 0.035
  description = "F5-TTS generation seconds per character on the T4. Measured 0.032 on g4dn.xlarge (#73)."

  validation {
    condition     = var.voice_gpu_seconds_per_char > 0
    error_message = "voice_gpu_seconds_per_char must be positive"
  }
}

variable "voice_gpu_transcribe_seconds" {
  type        = number
  default     = 10
  description = "Estimated extra GPU transcription time when no sampleTranscript is supplied (#73)."

  validation {
    condition     = var.voice_gpu_transcribe_seconds > 0
    error_message = "voice_gpu_transcribe_seconds must be positive"
  }
}

variable "voice_gpu_max_concurrent" {
  type        = number
  default     = 1
  description = "Maximum concurrent GPU clones. Each ECS GPU task reserves one physical GPU (#73)."

  validation {
    condition     = var.voice_gpu_max_concurrent >= 1 && floor(var.voice_gpu_max_concurrent) == var.voice_gpu_max_concurrent
    error_message = "voice_gpu_max_concurrent must be a positive whole number"
  }
}

variable "voice_gpu_scaleup_timeout_seconds" {
  type        = number
  default     = null
  description = "Measured seconds an ECS GPU task may remain unclaimed before CPU fallback. Required when voice_gpu_enabled is true; benchmark a cold start before choosing (#73)."

  validation {
    condition = var.voice_gpu_scaleup_timeout_seconds == null ? !var.voice_gpu_enabled : (
      var.voice_gpu_scaleup_timeout_seconds >= 60 &&
      var.voice_gpu_scaleup_timeout_seconds <= 1800
    )
    error_message = "When GPU is enabled, voice_gpu_scaleup_timeout_seconds must be set from benchmark results and be between 60 and 1800"
  }
}

variable "voice_gpu_instance_types" {
  type        = list(string)
  default     = ["g4dn.xlarge", "g6.xlarge", "g5.xlarge"]
  description = "Ordered on-demand GPU instance fallbacks for the ECS ASG (#73)."

  validation {
    condition = length(var.voice_gpu_instance_types) > 0 && length(distinct(var.voice_gpu_instance_types)) == length(var.voice_gpu_instance_types) && alltrue([
      for instance_type in var.voice_gpu_instance_types : contains(["g4dn.xlarge", "g6.xlarge", "g5.xlarge"], instance_type)
    ])
    error_message = "voice_gpu_instance_types must be a non-empty, duplicate-free list of g4dn.xlarge, g6.xlarge, and/or g5.xlarge"
  }
}

variable "voice_gpu_max_instances" {
  type        = number
  default     = 2
  description = "Maximum EC2 GPU instances in the ECS capacity provider; each listed type uses 4 G/VT vCPUs (#73)."

  validation {
    condition     = var.voice_gpu_max_instances >= 1 && var.voice_gpu_max_instances <= 8 && floor(var.voice_gpu_max_instances) == var.voice_gpu_max_instances
    error_message = "voice_gpu_max_instances must be a whole number from 1 through 8"
  }
}

variable "api_trust_proxy_hops" {
  type        = number
  default     = 1
  description = "Trusted proxy hops for X-Forwarded-For. 1 for direct Function URL; set to 2 when CloudFront (#79) is in front."

  validation {
    condition     = var.api_trust_proxy_hops >= 0 && var.api_trust_proxy_hops <= 10
    error_message = "api_trust_proxy_hops must be between 0 and 10"
  }
}

variable "web_price_class" {
  type        = string
  default     = "PriceClass_100"
  description = "CloudFront edge locations for the web app: PriceClass_100 (North America and Europe, cheapest), PriceClass_200 or PriceClass_All"

  validation {
    condition     = contains(["PriceClass_100", "PriceClass_200", "PriceClass_All"], var.web_price_class)
    error_message = "web_price_class must be PriceClass_100, PriceClass_200 or PriceClass_All"
  }
}

variable "web_custom_domain" {
  type        = string
  default     = ""
  description = "Optional custom domain for the web app, for example app.example.com. Leave empty to use the *.cloudfront.net domain (#79)"

  validation {
    condition     = trimspace(var.web_custom_domain) == "" || can(regex("^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$", trimspace(var.web_custom_domain)))
    error_message = "web_custom_domain must be empty or a lowercase DNS name like app.example.com"
  }
}

variable "web_certificate_arn" {
  type        = string
  default     = ""
  description = "Existing issued ACM certificate ARN in us-east-1 for web_custom_domain. Leave empty to create and validate a certificate with web_hosted_zone_id"
}

variable "web_hosted_zone_id" {
  type        = string
  default     = ""
  description = "Route53 hosted zone ID for web_custom_domain. Used to validate a new ACM certificate and to create the alias records; leave empty to manage DNS yourself"
}

variable "web_session_require_turnstile" {
  type        = bool
  default     = true
  description = "When true, POST /api/web/session returns 503 unless Turnstile is configured"
}

variable "web_session_ttl_seconds" {
  type        = number
  default     = 43200
  description = "Web session token lifetime"
}

variable "web_session_refresh_grace_seconds" {
  type        = number
  default     = 3600
  description = "How long after expiry a web session token can still be refreshed"
}

variable "web_session_max_age_seconds" {
  type        = number
  default     = 604800
  description = "Maximum total web session age; refresh cannot extend past this"
}

variable "web_session_max_active_jobs" {
  type        = number
  default     = 2
  description = "Queued or running jobs allowed per web session"
}

variable "web_session_max_clones_per_hour" {
  type        = number
  default     = 10
  description = "Clones allowed per web session per hour"
}

variable "web_session_max_creates_per_ip_per_hour" {
  type        = number
  default     = 20
  description = "Web sessions that may be created per IP per hour"
}

variable "cognito_deletion_protection" {
  type        = bool
  default     = true
  description = "Protect the accounts user pool from deletion (#114). Deleting the pool deletes every account"
}

variable "cognito_id_token_validity_minutes" {
  type        = number
  default     = 15
  description = "Lifetime of Cognito ID and access tokens. The API checks tokens statelessly, so this is how long a token keeps working after logout. The browser refreshes 60 s before expiry"

  validation {
    condition     = var.cognito_id_token_validity_minutes >= 5 && var.cognito_id_token_validity_minutes <= 1440
    error_message = "cognito_id_token_validity_minutes must be between 5 and 1440."
  }
}

variable "cognito_refresh_token_validity_days" {
  type        = number
  default     = 3
  description = "How long a login lasts before the user must enter their password again"

  validation {
    condition     = var.cognito_refresh_token_validity_days >= 1 && var.cognito_refresh_token_validity_days <= 3650
    error_message = "cognito_refresh_token_validity_days must be between 1 and 3650."
  }
}

variable "admin_emails" {
  type        = list(string)
  default     = []
  sensitive   = true
  description = "Emails that join the Cognito admin group when their account confirms (#117). Keep them out of the repository: set TF_VAR_admin_emails, a gitignored secrets.auto.tfvars, or the ADMIN_EMAILS GitHub secret the deploy workflow reads. Already-confirmed accounts are added by hand (README.md)"

  validation {
    condition     = alltrue([for email in var.admin_emails : can(regex("^[^@,\\s]+@[^@,\\s]+$", email))])
    error_message = "admin_emails must be plain email addresses, without commas or spaces."
  }
}

variable "notify_sender_email" {
  type        = string
  default     = ""
  sensitive   = true
  description = "Verified SES sender for the 'clone finished' emails (#120), e.g. no-reply@example.com. Empty (the default) turns the emails off and creates no SES identity. Keep it out of the repository: set TF_VAR_notify_sender_email or the NOTIFY_SENDER_EMAIL GitHub secret the deploy workflow reads. SES emails a verification link to it after the first apply (docs/deploy/aws/notifications.md)"

  validation {
    condition     = trimspace(var.notify_sender_email) == "" || can(regex("^[^@,\\s]+@[^@,\\s]+\\.[^@,\\s]+$", trimspace(var.notify_sender_email)))
    error_message = "notify_sender_email must be empty or one plain email address."
  }
}

variable "notify_site_url" {
  type        = string
  default     = ""
  description = "Public URL of the web app for the History link in the 'clone finished' emails (#120), e.g. https://d111111abcdef8.cloudfront.net. Empty means https://<web_custom_domain> when that is set; the deploy workflow fills it from the web_url output otherwise. With neither, the emails stay off"

  validation {
    condition     = trimspace(var.notify_site_url) == "" || can(regex("^https?://[^/?#\\s]+(/[^?#\\s]*)?$", trimspace(var.notify_site_url)))
    error_message = "notify_site_url must be empty or an http(s) URL without a query or fragment."
  }
}

variable "cognito_ses_email" {
  type        = bool
  default     = false
  description = "Send Cognito's sign-up codes and password resets through the SES identity of notify_sender_email (#147) instead of Cognito's built-in sender (about 50 emails a day). Off by default. Turn it on only after the sender is verified and the account has SES production access, or the apply fails or emails to unverified addresses are not delivered (docs/deploy/aws/notifications.md). Switching it either way updates the user pool in place"

  validation {
    condition     = !var.cognito_ses_email || trimspace(var.notify_sender_email) != ""
    error_message = "cognito_ses_email needs notify_sender_email: Cognito sends as that SES identity."
  }
}

variable "notify_min_seconds" {
  type        = number
  default     = 300
  description = "Only clones whose estimate is over this many seconds get a 'clone finished' email (#120). Shorter clones finish while the user is still watching"

  validation {
    condition     = var.notify_min_seconds >= 0
    error_message = "notify_min_seconds must be 0 or more."
  }
}
