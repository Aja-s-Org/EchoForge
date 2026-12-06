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

output "voice_jobs_table_name" {
  description = "DynamoDB table for voice jobs (#74)"
  value       = aws_dynamodb_table.voice_jobs.name
}

output "web_sessions_table_name" {
  description = "DynamoDB table for web sessions (#74)"
  value       = aws_dynamodb_table.web_sessions.name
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

output "job_queue_urls" {
  description = "CLONE_JOBS_QUEUE_URL for the API and JOB_EVENTS_QUEUE_URL for the clone worker"
  value = {
    clone_jobs = aws_sqs_queue.clone_jobs.url
    job_events = aws_sqs_queue.job_events.url
  }
}

output "job_queue_arns" {
  description = "Queue ARNs for the API Lambda's SQS event source mappings (#78)"
  value = {
    clone_jobs = aws_sqs_queue.clone_jobs.arn
    job_events = aws_sqs_queue.job_events.arn
  }
}

output "queue_policy_arns" {
  description = "Managed policies for the API (#78) and clone worker (#76) roles"
  value = {
    api    = aws_iam_policy.queue_api.arn
    worker = aws_iam_policy.queue_worker.arn
  }
}

output "dynamodb_policy_arns" {
  description = "Managed policies for DynamoDB job store access (#74)"
  value = {
    api    = aws_iam_policy.dynamodb_api.arn
    worker = aws_iam_policy.dynamodb_worker.arn
  }
}

output "ecs_cluster_name" {
  description = "ECS cluster for clone workers (#76)"
  value       = aws_ecs_cluster.this.name
}

output "ecs_cluster_arn" {
  description = "ECS cluster ARN for clone workers (#76)"
  value       = aws_ecs_cluster.this.arn
}

output "voice_clone_task_definition_arn" {
  description = "CPU clone task definition ARN for VOICE_CLONE_ECS_TASK_DEFINITION (#76)"
  value       = aws_ecs_task_definition.voice_inference_cpu.arn
}

output "voice_clone_task_definition_family" {
  description = "CPU clone task definition family (#76)"
  value       = aws_ecs_task_definition.voice_inference_cpu.family
}

output "voice_clone_gpu_task_definition_arn" {
  description = "GPU clone task definition ARN; null when voice_gpu_enabled is false (#73)"
  value       = var.voice_gpu_enabled ? aws_ecs_task_definition.voice_inference_gpu[0].arn : null
}

output "voice_gpu_capacity_provider_name" {
  description = "ECS managed-scaling GPU capacity provider; null when voice_gpu_enabled is false (#73)"
  value       = var.voice_gpu_enabled ? aws_ecs_capacity_provider.gpu[0].name : null
}

output "voice_clone_container_name" {
  description = "Container name overridden by the API when launching clone tasks (#76)"
  value       = "voice-inference"
}

output "ecs_api_policy_arn" {
  description = "Managed policy allowing the API Lambda to RunTask/StopTask clone workers (#76, #78)"
  value       = aws_iam_policy.ecs_api.arn
}

output "api_function_name" {
  description = "Backend API Lambda function name (#78)"
  value       = aws_lambda_function.api.function_name
}

output "api_function_url" {
  description = "Lambda Function URL origin; direct HTTP requests are rejected by CloudFront origin verification. Use web_url for API clients (#79)"
  value       = aws_lambda_function_url.api.function_url
}

output "api_lambda_role_arn" {
  description = "Execution role ARN for the backend API Lambda (#78)"
  value       = aws_iam_role.api_lambda.arn
}

output "service_api_key" {
  description = "Generated service API key (sk_...), first ECHOFORGE_API_KEYS version. Read with `terraform output -raw service_api_key`"
  value       = local.generated_service_api_key
  sensitive   = true
}

output "api_secret_arns" {
  description = "Secrets Manager ARNs for API secrets (#78)"
  value = {
    web_session_signing_key = aws_secretsmanager_secret.web_session_signing_key.arn
    api_keys                = aws_secretsmanager_secret.api_keys.arn
    turnstile_secret_key    = aws_secretsmanager_secret.turnstile_secret_key.arn
  }
}

output "web_bucket_name" {
  description = "Private S3 bucket holding dist/apps/web (#79)"
  value       = aws_s3_bucket.web.id
}

output "web_distribution_id" {
  description = "CloudFront distribution serving the web app; used for cache invalidations (#79)"
  value       = aws_cloudfront_distribution.web.id
}

output "web_distribution_domain_name" {
  description = "Default *.cloudfront.net domain of the web app (#79)"
  value       = aws_cloudfront_distribution.web.domain_name
}

output "web_url" {
  description = "Public URL of the web app (#79)"
  value       = local.web_domain == "" ? "https://${aws_cloudfront_distribution.web.domain_name}" : "https://${local.web_domain}"
}

output "cognito_user_pool_id" {
  description = "Cognito user pool for accounts (#114)"
  value       = aws_cognito_user_pool.accounts.id
}

output "cognito_web_client_id" {
  description = "Cognito app client the API uses for accounts (#114). Its secret is only in the API Lambda's environment"
  value       = aws_cognito_user_pool_client.web.id
}
