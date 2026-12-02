variable "aws_region" {
  type        = string
  default     = "us-west-2"
  description = "Region for the state bucket. Must match the backend block in ../versions.tf"

  validation {
    condition     = can(regex("^[a-z]{2}(-gov)?-[a-z]+-[0-9]+$", var.aws_region))
    error_message = "aws_region must look like us-west-2 or us-gov-west-1"
  }
}

variable "state_bucket_name" {
  type        = string
  default     = "echoforge-aws-tfstate-bf08ed2d"
  description = "Globally unique S3 bucket for Terraform state. Must match the backend block in ../versions.tf"

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$", var.state_bucket_name))
    error_message = "state_bucket_name must be a valid S3 bucket name"
  }
}
