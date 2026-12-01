terraform {
  required_version = ">= 1.5.0"

  # Shared state for Cloud Build and maintainers (#50); the bucket is
  # google_storage_bucket.tf_state in ci.tf. See "One-time setup" in README.md.
  backend "gcs" {
    bucket = "echoforge-tfstate-bf08ed2d"
    prefix = "infrastructure/gcp"
  }

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 5.0"
    }
    google-beta = {
      source  = "hashicorp/google-beta"
      version = "~> 5.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.0"
    }
  }
}

provider "google" {
  project = var.gcp_project_id
  region  = var.gcp_region

  # Optional: Professional touch to tag all resources automatically
  default_labels = {
    project    = "echoforge"
    managed-by = "terraform"
  }
}

# Firebase resources (hosting.tf) are only in the beta provider on 5.x.
provider "google-beta" {
  project = var.gcp_project_id
  region  = var.gcp_region
}
