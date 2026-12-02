output "state_bucket_name" {
  description = "Bucket the main configuration's S3 backend uses"
  value       = aws_s3_bucket.tf_state.id
}

output "state_bucket_region" {
  description = "Region the main configuration's S3 backend uses"
  value       = var.aws_region
}
