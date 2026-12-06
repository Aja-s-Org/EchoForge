terraform {
  # use_lockfile below needs Terraform 1.10 or newer.
  required_version = ">= 1.10.0"

  # Shared state for maintainers and the release workflow (#80). The bucket is
  # created once by bootstrap/; it is versioned and encrypted, and S3 native
  # locking replaces a DynamoDB lock table. See "One-time setup" in README.md.
  #
  # A backend block cannot use variables, so the bucket and region are literal.
  # Keep the region in step with aws_region; both are us-west-2 by default
  # because g6 (L4) capacity is available there.
  backend "s3" {
    bucket       = "echoforge-aws-tfstate-bf08ed2d"
    key          = "infrastructure/aws/terraform.tfstate"
    region       = "us-west-2"
    encrypt      = true
    use_lockfile = true
  }

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    # Zips the admin bootstrap trigger (admin.tf, #117).
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.7"
    }
  }
}

provider "aws" {
  region = var.aws_region

  default_tags {
    tags = {
      Project     = "EchoForge"
      Environment = var.environment
      ManagedBy   = "Terraform"
    }
  }
}

# CloudFront only accepts ACM certificates from us-east-1, wherever the rest of
# the stack runs (#79). web.tf uses this alias for an optional custom domain.
provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"

  default_tags {
    tags = {
      Project     = "EchoForge"
      Environment = var.environment
      ManagedBy   = "Terraform"
    }
  }
}
