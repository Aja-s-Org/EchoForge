locals {
  log_groups = {
    backend_api         = "/ecs/${var.app_name}/backend-api"
    voice_inference     = "/ecs/${var.app_name}/voice-inference"
    voice_inference_gpu = "/ecs/${var.app_name}/voice-inference-gpu"
  }
}

# Created up front so the task definitions added by #76 and #78 only have to
# reference the names in the log_groups output.
resource "aws_cloudwatch_log_group" "this" {
  for_each = local.log_groups

  name              = each.value
  retention_in_days = var.log_retention_days

  tags = {
    Name = each.value
  }
}
