# One-time setup

These steps were done once for `echoforge-494507`. Repeat them for a new project.

1. **State bucket.** Comment out `backend "gcs"` in `versions.tf`, then run:

   ```bash
   terraform init
   terraform apply -var image_tag=<tag> \
     -target=google_storage_bucket.tf_state \
     -target=google_storage_bucket.models \
     -target=google_service_account.deploy_sa \
     -target=google_project_iam_member.deploy_sa
   ```

   Restore the backend block, set its bucket to `terraform output -raw tf_state_bucket`, and run `terraform init -migrate-state`. Then run `terraform apply -refresh-only -var image_tag=<tag>` to record the outputs the pipeline reads. `terraform plan` should now show no changes other than the image tag.

2. **GitHub connection.** In the console, go to Cloud Build › Repositories (2nd gen) › Create host connection. Pick GitHub, region `us-central1`, and name it `github`. Authorise it and install the Google Cloud Build GitHub App on `Aja-s-Org/EchoForge` only. This is an OAuth grant, so Terraform can't do it.

3. **Trigger.** Set `cloudbuild_github_connection = "github"` in `terraform.tfvars` and deploy, either [by hand](./release#manual-deploy) or by releasing. That links the repository and creates the trigger.

4. **Images and models.** Create the Artifact Registry repository `echoforge-repo`; it isn't in Terraform. The models bucket already exists after step 1, so the first deploy stages the models before the job uses them.

5. **Secrets.** Terraform creates the secrets, the signing key and the first service API key. Existing API clients need a key from `terraform output -raw service_api_key`, or one added to `<app_name>-api-keys`. With the default `web_session_require_turnstile = true`, web sessions stay off (`503`) until a Turnstile secret is added; see [Web sessions › Turnstile](./web-sessions#turnstile).

6. **CI/CD.** Unset `CI_ENABLED` and `RELEASE_ENABLED`, or set them to anything but `false`; see [CI/CD switches](/contributing/ci-cd).
