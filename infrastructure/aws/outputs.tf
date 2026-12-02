output "aws_region" {
  description = "Region every resource uses"
  value       = var.aws_region
}

output "vpc_id" {
  description = "Dedicated VPC"
  value       = aws_vpc.main.id
}

output "public_subnet_ids" {
  description = "Public subnets, one per availability zone"
  value       = aws_subnet.public[*].id
}

output "availability_zones" {
  description = "Availability zones the public subnets use"
  value       = local.availability_zones
}

output "worker_security_group_id" {
  description = "Security group for clone workers; it has no inbound rules"
  value       = aws_security_group.worker.id
}

output "ecr_repository_urls" {
  description = "ECR repository URL keyed by image name"
  value       = { for name, repo in aws_ecr_repository.images : name => repo.repository_url }
}

output "ecr_repository_names" {
  description = "ECR repository name keyed by image name"
  value       = { for name, repo in aws_ecr_repository.images : name => repo.name }
}

output "log_group_names" {
  description = "CloudWatch log group name keyed by service"
  value       = { for name, group in aws_cloudwatch_log_group.this : name => group.name }
}

output "github_oidc_provider_arn" {
  description = "GitHub Actions OIDC provider"
  value       = aws_iam_openid_connect_provider.github.arn
}

output "deploy_role_arn" {
  description = "Role the release workflow assumes (#80)"
  value       = aws_iam_role.deploy.arn
}

output "budget_name" {
  description = "Account-wide monthly budget"
  value       = aws_budgets_budget.monthly.name
}

output "state_bucket_name" {
  description = "Terraform state bucket, managed by bootstrap/"
  value       = var.state_bucket_name
}

output "samples_bucket_name" {
  description = "ECHOFORGE_SAMPLES_BUCKET for the API and the clone worker"
  value       = aws_s3_bucket.samples.id
}

output "models_bucket_name" {
  description = "Bucket holding the staged model files"
  value       = aws_s3_bucket.models.id
}

output "model_bucket_uri" {
  description = "MODEL_BUCKET for the clone worker and for `nx run voice-inference:stage-models`"
  value       = local.model_bucket_uri
}

output "storage_policy_arns" {
  description = "Managed policies for the API (#78) and clone worker (#76) roles"
  value = {
    api    = aws_iam_policy.storage_api.arn
    worker = aws_iam_policy.storage_worker.arn
  }
}
