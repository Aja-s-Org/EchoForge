# Teardown

::: warning Shelved
The Google Cloud deployment is shelved as of 2026-12-06. It isn't maintained or tested, and may fall behind AWS: accounts, credits and the Chatterbox model will be AWS-only. AWS is the supported deploy target; see [AWS](/deploy/aws/).
:::

Everything in the configuration can be destroyed except the Terraform state bucket, the random suffix in its name and the GitHub Workload Identity pool. Those stay so a later `terraform apply` recreates the deployment with the same backend and sign-in. A deleted pool keeps its ID for 30 days, so destroying it would block bringing the deployment back for a month; pools are free.

1. **Stop releases to Google Cloud first**, so a merge can't release into a half-deleted project. If AWS is taking over, `gh variable set DEPLOY_TARGET --body aws` is enough ([Deploy target](/contributing/ci-cd#deploy-target)). Otherwise turn CI/CD off:

   ```bash
   gh variable set CI_ENABLED --body false
   gh variable set RELEASE_ENABLED --body false
   ```

2. **Destroy.** From a checkout of `main`, signed in with an account that owns the project:

   ```bash
   cd infrastructure/gcp
   terraform init
   terraform state list \
     | grep -vE '^(google_storage_bucket\.tf_state|random_id\.bucket_suffix|google_iam_workload_identity_pool|google_firebase_project\.default|google_firebase_hosting_site\.default|data\.)' \
     | sed 's/^/-target=/' | xargs terraform destroy -var image_tag=teardown
   ```

   Firebase can't be removed from a project, and the default Hosting site can't be deleted, so they're left out; both are free. `deletion_policy = "DELETE"` on the Firestore database makes the destroy delete it with every job and session record.

3. **Remove by hand** what isn't in Terraform:
   - the Artifact Registry repository `echoforge-repo` (the images);
   - any Vertex AI endpoints and models from [GPU](./gpu) tests;
   - the Hosting content: `firebase hosting:disable`.

## What was left after the December 2026 teardown

- The state bucket `echoforge-tfstate-bf08ed2d`, and `random_id.bucket_suffix` in state.
- Cloud Build's log buckets and the project's default service accounts.
- The Cloud Build GitHub connection. Releases no longer use it (#82), so it can be deleted in Cloud Build › Repositories.
- Firebase, with the default Hosting site disabled.

## Bringing it back

1. Recreate the Artifact Registry repository `echoforge-repo`.
2. As a project owner, recreate the deploy account and the GitHub Actions access (the deploy account can't grant itself these):

   ```bash
   cd infrastructure/gcp
   terraform init
   terraform apply -var image_tag=teardown \
     -target=google_project_iam_member.deploy_sa \
     -target=google_service_account_iam_member.github_release_wif \
     -target=google_project_iam_member.github_release \
     -target=google_service_account_iam_member.github_release_act_as_deploy \
     -target=google_storage_bucket_iam_member.github_release_sources
   ```

   Then set `GCP_WORKLOAD_IDENTITY_PROVIDER` and `GCP_RELEASE_SERVICE_ACCOUNT` as in [One-time setup](./setup), step 2.

3. Point releases here: `gh variable set DEPLOY_TARGET --body gcp`.
4. Turn CI/CD back on: `gh variable delete CI_ENABLED` and `gh variable delete RELEASE_ENABLED`. See [CI/CD switches](/contributing/ci-cd).
5. Release. The first deploy stages the models again.
