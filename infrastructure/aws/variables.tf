variable "app_name" {
  default = "echoforge-aws-backend"
}

variable "aws_region" {
  type    = string
  default = "us-east-1"
}

variable "aws_docker_image" {
  type        = string
  description = "The URI of the Docker image from ECR"
}

variable "environment" {
  default = "production"
}

variable "voice_sample_max_bytes" {
  type        = number
  default     = 52428800
  description = "Maximum voice sample size shared by presigned uploads and the API check"
}

variable "cors_origins" {
  type        = list(string)
  default     = ["http://localhost:4200"]
  description = "Browser origins allowed to use presigned sample uploads and result downloads"
}