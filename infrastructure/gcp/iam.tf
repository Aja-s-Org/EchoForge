# 1. Create a dedicated Service Account for EchoForge
resource "google_service_account" "backend_sa" {
  account_id   = "echoforge-api-sa"
  display_name = "EchoForge API Identity"
  description  = "Used by Cloud Run to generate pre-signed URLs and access Storage"
}

# Allow the backend Service Account to create Signed URLs
resource "google_project_iam_member" "backend_sa_token_creator" {
  project = var.gcp_project_id
  role    = "roles/iam.serviceAccountTokenCreator"
  member  = "serviceAccount:${google_service_account.backend_sa.email}"
}

# 2. Grant the Service Account permission to the Bucket
resource "google_storage_bucket_iam_member" "storage_admin" {
  # Fix: Use the real resource name since we are in the root folder
  bucket = google_storage_bucket.samples.name

  role   = "roles/storage.objectAdmin" # Perfect role for signed URLs and PUT/GET
  member = "serviceAccount:${google_service_account.backend_sa.email}"
}

# 3. Identity for the voice inference service: it only reads model files.
resource "google_service_account" "voice_inference_sa" {
  account_id   = "echoforge-inference-sa"
  display_name = "EchoForge Voice Inference Identity"
  description  = "Used by the voice inference Cloud Run service to read model files"
}

resource "google_storage_bucket_iam_member" "voice_inference_models_reader" {
  bucket = google_storage_bucket.models.name
  role   = "roles/storage.objectViewer"
  member = "serviceAccount:${google_service_account.voice_inference_sa.email}"
}

# 4. The Cloud Run job has its own identity. The HTTP service must not inherit
# sample, Firestore or Pub/Sub permissions just because it shares an image.
resource "google_service_account" "voice_clone_sa" {
  account_id   = "echoforge-voice-clone-sa"
  display_name = "EchoForge Voice Clone Job Identity"
  description  = "Used by the Cloud Run job that runs one clone per execution"
}

resource "google_storage_bucket_iam_member" "voice_clone_models_reader" {
  bucket = google_storage_bucket.models.name
  role   = "roles/storage.objectViewer"
  member = "serviceAccount:${google_service_account.voice_clone_sa.email}"
}

# The job reads the uploaded sample and writes the generated WAV, but must not
# be able to delete objects in the samples bucket.
resource "google_storage_bucket_iam_member" "voice_clone_samples_viewer" {
  bucket = google_storage_bucket.samples.name
  role   = "roles/storage.objectViewer"
  member = "serviceAccount:${google_service_account.voice_clone_sa.email}"
}

resource "google_storage_bucket_iam_member" "voice_clone_samples_creator" {
  bucket = google_storage_bucket.samples.name
  role   = "roles/storage.objectCreator"
  member = "serviceAccount:${google_service_account.voice_clone_sa.email}"
}

# The API and the job both read and write job documents.
resource "google_project_iam_member" "backend_sa_firestore_user" {
  project = var.gcp_project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.backend_sa.email}"

  depends_on = [google_firestore_database.voice_jobs]
}

resource "google_project_iam_member" "voice_clone_sa_firestore_user" {
  project = var.gcp_project_id
  role    = "roles/datastore.user"
  member  = "serviceAccount:${google_service_account.voice_clone_sa.email}"

  depends_on = [google_firestore_database.voice_jobs]
}
