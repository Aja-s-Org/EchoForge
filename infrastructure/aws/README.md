# EchoForge on AWS

Terraform for the AWS foundation (#72), the base the other AWS issues add to.
The old starter configuration (default VPC, one always-on ECS service, port
3000 open to the world) has been replaced.

## What this creates

| Resource | Purpose |
|---|---|
| `aws_s3_bucket.tf_state` (in `bootstrap/`) | Terraform state, versioned, encrypted and locked with S3 native locking |
| `aws_vpc.main` and two `aws_subnet.public` | Dedicated VPC across two AZs, no NAT gateway |
| `aws_vpc_endpoint.s3`, `aws_vpc_endpoint.dynamodb` | Free gateway endpoints so AWS traffic stays off the internet path |
| `aws_security_group.worker` | Clone workers: **no inbound rules**, egress for AWS APIs |
| `aws_ecr_repository.images` | `backend-api`, `voice-inference` and `voice-inference-gpu` repositories |
| `aws_ecr_lifecycle_policy.images` | Keeps the last 10 `v*` release images, expires untagged layers |
| `aws_iam_openid_connect_provider.github` | GitHub Actions OIDC, no long-lived AWS keys |
| `aws_iam_role.deploy` | Deploy role limited to this repository's release tags (#80) |
| `aws_budgets_budget.monthly` | Account-wide budget with email alerts |
| `aws_cloudwatch_log_group.this` | API and worker log groups with 14-day retention |
| `aws_s3_bucket.samples` | Uploaded samples and generated audio, deleted after 1 day; CORS for `cors_origins` ([Storage](#storage)) |
| `aws_s3_bucket.models` | Model files the clone worker copies at startup (`model_bucket_uri`) |
| `aws_iam_policy.storage_api`, `aws_iam_policy.storage_worker` | Bucket access for the API (#78) and worker (#76) roles |

Deliberately not here yet: DynamoDB (#74), SQS/EventBridge (#75), the ECS
launcher and CPU task (#76), the API service and Secrets Manager (#78),
CloudFront (#79), and the release workflow (#80).

## Region

`aws_region` defaults to `us-west-2`, where `g6` (NVIDIA L4) instances are
available for GPU clones (#73). The region is a variable everywhere in the
resources; the only literal copy is in the S3 backend block in `versions.tf`,
because Terraform backend blocks cannot use variables. Keep the two in step if
you change region.

## One-time setup

The state bucket cannot be created by the configuration that uses it, so it has
its own small root with local state:

```bash
cd infrastructure/aws/bootstrap
terraform init
terraform apply
```

The bucket name is committed in `bootstrap/terraform.tfvars` and
`../versions.tf`, so a clean checkout can then initialise the main root
directly:

```bash
cd infrastructure/aws
terraform init
terraform plan
terraform apply
```

Run the first main apply as an administrator: it creates the GitHub OIDC
provider and the deploy role. Later applies can use the deploy role from the
release workflow.

`bootstrap/terraform.tfstate` is local and git-ignored. Keep it: without it
Terraform no longer knows about the bucket (which has `prevent_destroy`). To
move the bucket name, change `bootstrap/terraform.tfvars`, `terraform.tfvars`
and the backend block in `versions.tf` together.

### If the account already has a GitHub OIDC provider

An AWS account can only have one provider per URL. If another project already
created `https://token.actions.githubusercontent.com`, import it instead of
letting Terraform create a second one:

```bash
terraform import aws_iam_openid_connect_provider.github \
  arn:aws:iam::<account-id>:oidc-provider/token.actions.githubusercontent.com
```

### Budget email

Set `budget_alert_email` in `terraform.tfvars` before the first apply. AWS
emails the address to confirm the subscription. The budget covers the whole
account, so spend from other projects counts too; adjust
`monthly_budget_usd` (default `50`) as needed.

## Deploy identity

`terraform output -raw deploy_role_arn` is the role GitHub Actions assumes. Its
trust policy only accepts tokens whose `sub` matches
`repo:Aja-s-Org/EchoForge:ref:refs/tags/v*`: this repository's release tags.
Change `github_deploy_refs` if the release workflow uses a GitHub environment
(for example `environment:release`) or a different ref.

The role has `PowerUserAccess` plus an inline policy for the IAM operations
Terraform needs, limited to `echoforge*` names. That mirrors the broad GCP
deploy service account: anyone who can push a release tag can change the
stack. Remove the OIDC provider or tighten the trust policy to stop deploys.

The release workflow (#80) should push images as
`<repository-url>:<release-tag>` and pass the tags to `terraform apply`. The
repository URLs are in `terraform output ecr_repository_urls`.

## Images and retention

The three repositories are immutable: a release tag cannot be overwritten, so
re-running a release for an earlier tag rebuilds and pushes the same name only
if that tag does not already exist. The lifecycle policy keeps the newest
`ecr_release_images_to_keep` `v*` images and expires untagged layers after
seven days. Repositories use `force_delete = true` so a teardown is not blocked
by leftover images.

## Storage

Clients upload samples straight to `samples_bucket_name` with a presigned POST
whose policy enforces `content-length-range` (1 byte to `VOICE_SAMPLE_MAX_BYTES`),
because S3 cannot enforce a size on a presigned PUT. Results are downloaded
with a 15-minute presigned GET. The API only signs.

- **Retention:** everything in the samples bucket (`uploads/`, `voice_samples/`,
  `voice_results/`) expires after 1 day. S3 applies lifecycle rules
  asynchronously, so an object can outlive that by up to about a day.
- **CORS:** `cors_origins` lists the browser origins (default
  `http://localhost:4200`). Add the CloudFront domain once #79 hosts the web app.
- **Access:** both buckets block public access, are encrypted (SSE-S3) and
  refuse plain HTTP. The API and worker roles get `storage_policy_arns`.
- **Models:** stage the pinned files once, with your admin profile:

  ```bash
  MODEL_BUCKET="$(terraform -chdir=infrastructure/aws output -raw model_bucket_uri)" \
    npx nx run voice-inference:stage-models
  ```

## Teardown

```bash
cd infrastructure/aws
terraform destroy
```

This removes everything in the main root. The state bucket lives in
`bootstrap/` and remains, so the next apply recreates the stack with the same
backend. `bootstrap` has `prevent_destroy = true`; if you really want to remove
the bucket, delete that guard and run `terraform destroy` there too.

If the old starter configuration was ever applied, destroy it from the old
checkout **before** switching to this backend. The old state is local; the new
configuration cannot see the default-VPC service or its `0.0.0.0/0:3000`
security group. The old files no longer exist on `main`.

## Network notes

- There is no NAT gateway. Public subnets map public IPs, which is what makes
  ECR, SQS and CloudWatch reachable without one. Assign public IPs to tasks
  that need them.
- Security groups for clone workers have no ingress. The queue and internal
  API calls start work; nothing connects in.
- S3 and DynamoDB use gateway endpoints. Interface endpoints are not created:
  with no NAT gateway they would add hourly cost without removing a data
  transfer charge.
