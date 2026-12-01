# Release-and-deploy pipeline (#50): a release tag on GitHub triggers
# cloudbuild.yaml, which builds both images in GCP and applies this
# configuration as echoforge-deploy-sa. See "Release and deploy" in README.md.

# Remote state (backend "gcs" in versions.tf). Versioned so an earlier state
# can be restored; the GCS backend locks the state during plan and apply.
resource "google_storage_bucket" "tf_state" {
  name                        = "echoforge-tfstate-${random_id.bucket_suffix.hex}"
  location                    = upper(var.gcp_region)
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  versioning {
    enabled = true
  }

  # Keep the last 20 earlier versions of the state.
  lifecycle_rule {
    condition {
      num_newer_versions = 20
      with_state         = "ARCHIVED"
    }
    action {
      type = "Delete"
    }
  }

  lifecycle {
    prevent_destroy = true
  }
}

# Cloud Build runs the deploy as this account instead of the default Cloud
# Build service account. Terraform manages service accounts, project IAM and a
# custom role, so the account needs IAM admin roles: anyone who can run a build
# as it, or push a release tag, can change the project. Only the trigger below
# and maintainers running the manual deploy in README.md use it.
resource "google_service_account" "deploy_sa" {
  account_id   = "echoforge-deploy-sa"
  display_name = "EchoForge release deploy (Cloud Build)"
}

locals {
  deploy_sa_roles = toset([
    "roles/artifactregistry.writer",         # push both images
    "roles/browser",                         # read the project (data.google_project)
    "roles/cloudbuild.builds.editor",        # manage the trigger below
    "roles/cloudbuild.connectionAdmin",      # link the GitHub repository to the connection
    "roles/cloudscheduler.admin",            # queue sweep scheduler job
    "roles/datastore.owner",                 # Firestore database and TTL field
    "roles/firebase.admin",                  # add Firebase, Hosting site and `firebase deploy` (#59)
    "roles/iam.roleAdmin",                   # custom roles
    "roles/iam.serviceAccountAdmin",         # runtime service accounts and their IAM
    "roles/iam.serviceAccountUser",          # deploy services and jobs that run as them
    "roles/logging.logWriter",               # build logs (CLOUD_LOGGING_ONLY)
    "roles/pubsub.admin",                    # topics, subscriptions and their IAM
    "roles/resourcemanager.projectIamAdmin", # project-level IAM members
    "roles/run.admin",                       # API service and voice-clone job
    "roles/secretmanager.admin",             # web-session secrets, versions and their IAM (#58)
    "roles/serviceusage.serviceUsageAdmin",  # google_project_service
    "roles/storage.admin",                   # buckets, bucket IAM, state, models
  ])
}

resource "google_project_iam_member" "deploy_sa" {
  for_each = local.deploy_sa_roles
  project  = var.gcp_project_id
  role     = each.value
  member   = "serviceAccount:${google_service_account.deploy_sa.email}"
}

# The trigger needs the Cloud Build GitHub connection, which can only be
# authorised in the console (one-time step in README.md). Until
# cloudbuild_github_connection is set, nothing below exists.
locals {
  github_connection_id = "projects/${var.gcp_project_id}/locations/${var.gcp_region}/connections/${var.cloudbuild_github_connection}"
}

resource "google_cloudbuildv2_repository" "echoforge" {
  count             = var.cloudbuild_github_connection == "" ? 0 : 1
  location          = var.gcp_region
  name              = replace(var.github_repository, "/", "-")
  parent_connection = local.github_connection_id
  remote_uri        = "https://github.com/${var.github_repository}.git"
}

resource "google_cloudbuild_trigger" "release_deploy" {
  count       = var.cloudbuild_github_connection == "" ? 0 : 1
  name        = "echoforge-release-deploy"
  location    = var.gcp_region
  description = "Build and deploy every release tag (#50)"
  filename    = "cloudbuild.yaml"

  service_account = google_service_account.deploy_sa.id

  repository_event_config {
    repository = google_cloudbuildv2_repository.echoforge[0].id
    push {
      tag = var.release_tag_pattern
    }
  }

  depends_on = [google_project_iam_member.deploy_sa]
}

output "tf_state_bucket" {
  description = "Bucket holding the Terraform state (backend \"gcs\" in versions.tf)"
  value       = google_storage_bucket.tf_state.name
}

output "deploy_service_account" {
  description = "Service account Cloud Build deploys as"
  value       = google_service_account.deploy_sa.email
}
