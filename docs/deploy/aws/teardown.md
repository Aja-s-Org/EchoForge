# AWS teardown

Tear down AWS resources deliberately. The release workflow depends on the deploy role and OIDC trust; removing them too early can make automated cleanup or redeploy impossible.

## Before destroying

1. **Stop releases targeting AWS** if you are not moving to another active target:

   ```bash
   gh variable set DEPLOY_TARGET --body none
   ```

   Switching `DEPLOY_TARGET` to `gcp` would release to the [shelved Google Cloud deployment](../gcp), which isn't maintained or tested; do it only if that deployment has been restored and checked.

2. **Disable GPU first** if it was enabled, and confirm no active clone tasks remain. This avoids leaving GPU instances or capacity-provider resources in a confusing state.

3. **Turn off the user pool's deletion protection** if you really mean to delete every account: set `cognito_deletion_protection = false` and apply once. Otherwise `terraform destroy` stops at the Cognito user pool. See [Accounts](./accounts).

4. **Understand the deploy-role dependency.** `aws_iam_role_policy.deploy_terraform` and the GitHub OIDC/deploy role are admin-applied resources. Do not destroy them before the rest of the stack if you still need the GitHub Actions deploy role to run Terraform. Remove them last, as an administrator.

## Destroy the main stack

From an administrator-capable checkout:

```bash
cd infrastructure/aws
terraform init
terraform destroy
```

If you need to preserve the deploy role/OIDC for a controlled cleanup, use targeted destroys or an admin plan that leaves `ci.tf` resources until the final step. The key rule is: **do not remove `aws_iam_role_policy.deploy_terraform` / OIDC deploy identity before they are no longer needed by the release workflow.**

## State bucket

The Terraform state bucket is created by `infrastructure/aws/bootstrap` and is not managed by the main stack. `bootstrap` has `prevent_destroy` protection. Only remove it after you are certain you no longer need the state or the ability to recreate the stack with the same backend.

## Manual cleanup

Check for resources not fully captured by Terraform state or intentionally retained:

- ECR images/repositories if `force_delete` behavior or repository policies leave artifacts behind.
- CloudWatch log groups if retention/policies differ from expectations.
- Secrets Manager secrets scheduled for deletion/recovery windows.
- Route 53 records/certificates created outside Terraform or custom-domain resources you want to keep.
- Old model prefixes in the models bucket if you want a complete data wipe.

## Bringing AWS back

Re-run [One-time setup](./setup), restore `AWS_DEPLOY_ROLE_ARN` / `DEPLOY_TARGET=aws`, stage models, and let a release tag deploy, or run the AWS deploy workflow from a release tag.
