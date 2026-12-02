terraform {
  required_version = ">= 1.10.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

# The bootstrap root deliberately uses local state: it creates the bucket that
# the main configuration's S3 backend needs. Keep bootstrap/terraform.tfstate
# (or re-import the bucket) so Terraform can still manage it later.
provider "aws" {
  region = var.aws_region

  default_tags {
    tags = {
      Project   = "EchoForge"
      ManagedBy = "Terraform"
      Purpose   = "terraform-state"
    }
  }
}
