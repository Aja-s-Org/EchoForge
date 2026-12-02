terraform {
  required_version = ">= 1.10.0"

  # After the state bucket exists, bootstrap state is stored in that same bucket
  # under its own key. This avoids losing the only record of the bucket in a
  # git-ignored local state file.
  backend "s3" {
    bucket       = "echoforge-aws-tfstate-bf08ed2d"
    key          = "bootstrap/terraform.tfstate"
    region       = "us-west-2"
    encrypt      = true
    use_lockfile = true
  }

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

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
