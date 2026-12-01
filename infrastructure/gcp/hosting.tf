# Firebase Hosting for the web app (#59). Terraform adds Firebase to the
# project and creates the default Hosting site, <project>.web.app. The files
# are uploaded by the deploy-web step in cloudbuild.yaml (`firebase deploy`,
# configured by firebase.json at the repository root), because Terraform can't
# upload Hosting content. firebase.json rewrites /api/** to the
# echoforge-api Cloud Run service, so the browser calls the API on the same
# origin and never holds an API key.

resource "google_project_service" "firebase" {
  for_each = toset([
    "firebase.googleapis.com",
    "firebasehosting.googleapis.com",
  ])
  project            = var.gcp_project_id
  service            = each.value
  disable_on_destroy = false

  # Wait for the deploy account's roles/firebase.admin (ci.tf).
  depends_on = [google_project_iam_member.deploy_sa]
}

resource "google_firebase_project" "default" {
  provider = google-beta
  project  = var.gcp_project_id

  depends_on = [google_project_service.firebase]
}

resource "google_firebase_hosting_site" "default" {
  provider = google-beta
  project  = google_firebase_project.default.project
  site_id  = var.gcp_project_id
}

output "web_url" {
  value       = google_firebase_hosting_site.default.default_url
  description = "The web app on Firebase Hosting"
}
