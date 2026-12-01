# Teardown

Everything in the configuration can be destroyed except the Terraform state bucket and the random suffix in its name. Those stay so a later `terraform apply` recreates the deployment with the same backend.

1. **Turn CI/CD off first**, so a merge can't release into a half-deleted project:

   ```bash
   gh variable set CI_ENABLED --body false
   gh variable set RELEASE_ENABLED --body false
   ```

2. **Destroy.** From a checkout of `main`, signed in with an account that owns the project:

   ```bash
   cd infrastructure/gcp
   terraform init
   terraform state list \
     | grep -vE '^(google_storage_bucket\.tf_state|random_id\.bucket_suffix|google_firebase_project\.default|google_firebase_hosting_site\.default|data\.)' \
     | sed 's/^/-target=/' | xargs terraform destroy -var image_tag=teardown
   ```

   Firebase can't be removed from a project, and the default Hosting site can't be deleted, so they're left out; both are free. `deletion_policy = "DELETE"` on the Firestore database makes the destroy delete it with every job and session record.

3. **Remove by hand** what isn't in Terraform:
   - the Artifact Registry repository `echoforge-repo` (the images);
   - any Vertex AI endpoints and models from [GPU](./gpu) tests;
   - the `<project>_cloudbuild` source bucket;
   - the Hosting content: `firebase hosting:disable`.

## What was left after the December 2026 teardown

- The state bucket `echoforge-tfstate-bf08ed2d`, and `random_id.bucket_suffix` in state.
- Cloud Build's log buckets and the project's default service accounts.
- The Cloud Build GitHub connection.
- Firebase, with the default Hosting site disabled.

## Bringing it back

1. Recreate the Artifact Registry repository `echoforge-repo`.
2. Turn CI/CD back on: `gh variable delete CI_ENABLED` and `gh variable delete RELEASE_ENABLED`. See [CI/CD switches](/contributing/ci-cd).
3. Release. The first deploy stages the models again.
