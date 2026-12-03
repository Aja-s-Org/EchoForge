# Release-and-deploy pipeline (#50, #82): when DEPLOY_TARGET is "gcp", the
# Deploy (GCP) workflow runs cloudbuild.yaml for each release tag, which builds
# both images in GCP and applies this configuration as echoforge-deploy-sa.
# See docs/deploy/release.md.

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
# as it, or push a release tag, can change the project. Only release builds
# (started by echoforge-github-release below) and maintainers running the
# manual deploy use it.
resource "google_service_account" "deploy_sa" {
  account_id   = "echoforge-deploy-sa"
  display_name = "EchoForge release deploy (Cloud Build)"
}

locals {
  deploy_sa_roles = toset([
    "roles/artifactregistry.writer",         # push both images
    "roles/browser",                         # read the project (data.google_project)
    "roles/cloudscheduler.admin",            # queue sweep scheduler job
    "roles/datastore.owner",                 # Firestore database and TTL field
    "roles/firebase.admin",                  # add Firebase, Hosting site and `firebase deploy` (#59)
    "roles/iam.roleAdmin",                   # custom roles
    "roles/iam.serviceAccountAdmin",         # runtime service accounts and their IAM
    "roles/iam.serviceAccountUser",          # deploy services and jobs that run as them
    "roles/iam.workloadIdentityPoolViewer",  # read the GitHub pool below (an administrator changes it)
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

# GitHub Actions starts the release build (#82). The Deploy (GCP) workflow runs
# only when the DEPLOY_TARGET repository variable is "gcp", so one variable
# picks which cloud a release deploys to. It signs in through Workload Identity
# Federation (no JSON key) as echoforge-github-release, uploads the tag's
# checkout and runs `gcloud builds submit` with cloudbuild.yaml as
# echoforge-deploy-sa. That account can only start builds as the deploy
# account; the deploy account still does everything else.
#
# Creating the pool, the provider and these grants needs an administrator,
# like the deploy role in infrastructure/aws/ci.tf: the deploy account can
# read them, not change them. See "Bringing it back" in docs/deploy/teardown.md.
resource "google_project_service" "sts" {
  project            = var.gcp_project_id
  service            = "sts.googleapis.com"
  disable_on_destroy = false
}

resource "google_iam_workload_identity_pool" "github" {
  workload_identity_pool_id = "github"
  display_name              = "GitHub Actions"
  description               = "Release workflows in ${var.github_repository} (#82)"

  depends_on = [google_project_service.sts, google_project_service.iamcredentials]
}

resource "google_iam_workload_identity_pool_provider" "github" {
  workload_identity_pool_id          = google_iam_workload_identity_pool.github.workload_identity_pool_id
  workload_identity_pool_provider_id = "github-actions"
  display_name                       = "GitHub Actions OIDC"

  attribute_mapping = {
    "google.subject"       = "assertion.sub"
    "attribute.repository" = "assertion.repository"
    "attribute.ref"        = "assertion.ref"
  }

  # Only this repository, and only release tags, like the AWS deploy role.
  attribute_condition = "assertion.repository == '${var.github_repository}' && assertion.ref.startsWith('refs/tags/v')"

  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

resource "google_service_account" "github_release" {
  account_id   = "echoforge-github-release"
  display_name = "EchoForge release builds from GitHub Actions"
  description  = "Starts cloudbuild.yaml as echoforge-deploy-sa from the Deploy (GCP) workflow (#82)"
}

resource "google_service_account_iam_member" "github_release_wif" {
  service_account_id = google_service_account.github_release.name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github.name}/attribute.repository/${var.github_repository}"
}

# Start and watch builds. Builds run as a service account the caller can act
# as, and the only one granted below is the deploy account.
resource "google_project_iam_member" "github_release" {
  for_each = toset([
    "roles/cloudbuild.builds.editor",
    "roles/serviceusage.serviceUsageConsumer",
  ])
  project = var.gcp_project_id
  role    = each.value
  member  = "serviceAccount:${google_service_account.github_release.email}"
}

resource "google_service_account_iam_member" "github_release_act_as_deploy" {
  service_account_id = google_service_account.deploy_sa.name
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.github_release.email}"
}

# Where `gcloud builds submit` uploads the checkout. Kept for a day, like the
# rest of the project's data.
resource "google_storage_bucket" "build_sources" {
  name                        = "${var.gcp_project_id}-build-sources"
  location                    = upper(var.gcp_region)
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = true

  lifecycle_rule {
    condition {
      age = 1
    }
    action {
      type = "Delete"
    }
  }
}

resource "google_storage_bucket_iam_member" "github_release_sources" {
  bucket = google_storage_bucket.build_sources.name
  role   = "roles/storage.admin"
  member = "serviceAccount:${google_service_account.github_release.email}"
}

output "github_workload_identity_provider" {
  description = "GCP_WORKLOAD_IDENTITY_PROVIDER repository variable for the Deploy (GCP) workflow"
  value       = google_iam_workload_identity_pool_provider.github.name
}

output "github_release_service_account" {
  description = "GCP_RELEASE_SERVICE_ACCOUNT repository variable for the Deploy (GCP) workflow"
  value       = google_service_account.github_release.email
}

output "build_sources_bucket" {
  description = "Bucket the Deploy (GCP) workflow uploads the release checkout to"
  value       = google_storage_bucket.build_sources.name
}

output "tf_state_bucket" {
  description = "Bucket holding the Terraform state (backend \"gcs\" in versions.tf)"
  value       = google_storage_bucket.tf_state.name
}

output "deploy_service_account" {
  description = "Service account Cloud Build deploys as"
  value       = google_service_account.deploy_sa.email
}
