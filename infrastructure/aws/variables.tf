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
  default     = 10
  description = "Release images (tags starting with v) kept per ECR repository"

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
  description = "Browser origins allowed to upload samples to and download results from the samples bucket. Add the CloudFront domain once the web app is hosted (#79)"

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
  default     = false
  description = "Run the job sweep every minute. Leave off until the API Lambda it invokes exists (#78)"
}

variable "voice_inference_image_tag" {
  type        = string
  description = "Tag of the voice-inference image in ECR. Set by the release workflow (#80); repositories are immutable so :latest cannot be updated."

  validation {
    condition     = length(trimspace(var.voice_inference_image_tag)) > 0 && can(regex("^[A-Za-z0-9_.-]+$", var.voice_inference_image_tag))
    error_message = "voice_inference_image_tag must be a non-empty image tag (for example a v* release tag)"
  }
}
