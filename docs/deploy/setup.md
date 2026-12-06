# One-time setup

::: warning Shelved
The Google Cloud deployment is shelved as of 2026-12-06. It isn't maintained or tested, and may fall behind AWS: accounts, credits and the Chatterbox model will be AWS-only. AWS is the supported deploy target; see [AWS](/deploy/aws/).
:::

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

2. **GitHub Actions access.** Workload Identity Federation lets the `Deploy (GCP)` workflow sign in without a key. The deploy account can't create the pool, so as a project owner run:

   ```bash
   terraform apply -var image_tag=<tag> \
     -target=google_service_account_iam_member.github_release_wif \
     -target=google_project_iam_member.github_release \
     -target=google_service_account_iam_member.github_release_act_as_deploy \
     -target=google_storage_bucket_iam_member.github_release_sources
   ```

   Then set the repository variables the workflow reads:

   ```bash
   gh variable set GCP_WORKLOAD_IDENTITY_PROVIDER --body "$(terraform output -raw github_workload_identity_provider)"
   gh variable set GCP_RELEASE_SERVICE_ACCOUNT --body "$(terraform output -raw github_release_service_account)"
   ```

3. **Deploy target.** `gh variable set DEPLOY_TARGET --body gcp`, so releases deploy here and not to AWS. `gcp` is a shelved value; `aws` is the supported one. See [Deploy target](/contributing/ci-cd#deploy-target).

4. **Images and models.** Create the Artifact Registry repository `echoforge-repo`; it isn't in Terraform. The models bucket already exists after step 1, so the first deploy stages the models before the job uses them.

5. **Secrets.** Terraform creates the secrets, the signing key and the first service API key. Existing API clients need a key from `terraform output -raw service_api_key`, or one added to `<app_name>-api-keys`. With the default `web_session_require_turnstile = true`, web sessions stay off (`503`) until a Turnstile secret is added; see [Web sessions › Turnstile](./web-sessions#turnstile).

6. **CI/CD.** Unset `CI_ENABLED` and `RELEASE_ENABLED`, or set them to anything but `false`; see [CI/CD switches](/contributing/ci-cd).
