# Optional ECS GPU capacity (#73). Fargate remains the CPU path; GPU tasks run
# on an ECS GPU-optimized AL2023 AMI behind a managed EC2 Auto Scaling group.
# The ASG starts at zero and the capacity provider scales it from RunTask demand.

locals {
  api_gpu_env = var.voice_gpu_enabled ? {
    VOICE_CLONE_ECS_GPU_TASK_DEFINITION = aws_ecs_task_definition.voice_inference_gpu[0].arn
    ECS_GPU_CAPACITY_PROVIDER           = aws_ecs_capacity_provider.gpu[0].name
    VOICE_GPU_THRESHOLD_SECONDS         = tostring(var.voice_gpu_threshold_seconds)
    VOICE_GPU_STARTUP_SECONDS           = tostring(var.voice_gpu_startup_seconds)
    VOICE_GPU_SECONDS_PER_CHAR          = tostring(var.voice_gpu_seconds_per_char)
    VOICE_GPU_TRANSCRIBE_SECONDS        = tostring(var.voice_gpu_transcribe_seconds)
    VOICE_GPU_MAX_CONCURRENT            = tostring(var.voice_gpu_max_concurrent)
    VOICE_GPU_SCALEUP_TIMEOUT_SECONDS = (
      var.voice_gpu_scaleup_timeout_seconds == null
      ? ""
      : tostring(var.voice_gpu_scaleup_timeout_seconds)
    )
    VOICE_ENHANCE_GPU_STARTUP_SECONDS                       = tostring(var.voice_enhance_gpu_startup_seconds)
    VOICE_ENHANCE_GPU_THRESHOLD_SECONDS                     = tostring(var.voice_enhance_gpu_threshold_seconds)
    VOICE_ENHANCE_STRONG_DENOISE_GPU_SECONDS_PER_SECOND     = tostring(var.voice_enhance_strong_denoise_gpu_seconds_per_second)
    VOICE_ENHANCE_STRONG_DENOISE_GPU_MAX_PROCESSING_SECONDS = tostring(var.voice_enhance_strong_denoise_gpu_max_processing_seconds)
    VOICE_ENHANCE_REMOVE_MUSIC_GPU_SECONDS_PER_SECOND       = tostring(var.voice_enhance_remove_music_gpu_seconds_per_second)
    VOICE_ENHANCE_REMOVE_MUSIC_GPU_MAX_PROCESSING_SECONDS   = tostring(var.voice_enhance_remove_music_gpu_max_processing_seconds)
    VOICE_ENHANCE_RESTORE_GPU_SECONDS_PER_SECOND            = tostring(var.voice_enhance_restore_gpu_seconds_per_second)
    VOICE_ENHANCE_RESTORE_GPU_MAX_PROCESSING_SECONDS        = tostring(var.voice_enhance_restore_gpu_max_processing_seconds)
  } : {}
}

data "aws_ssm_parameter" "ecs_gpu_ami" {
  count = var.voice_gpu_enabled ? 1 : 0

  name = "/aws/service/ecs/optimized-ami/amazon-linux-2023/gpu/recommended/image_id"
}

data "aws_iam_policy_document" "ecs_gpu_instance_assume_role" {
  count = var.voice_gpu_enabled ? 1 : 0

  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "ecs_gpu_instance" {
  count = var.voice_gpu_enabled ? 1 : 0

  name                 = "${var.app_name}-ecs-gpu-instance"
  description          = "ECS GPU capacity provider container instance role (#73)"
  assume_role_policy   = data.aws_iam_policy_document.ecs_gpu_instance_assume_role[0].json
  permissions_boundary = aws_iam_policy.permissions_boundary.arn

  tags = {
    Name = "${var.app_name}-ecs-gpu-instance"
  }
}

resource "aws_iam_role_policy_attachment" "ecs_gpu_instance" {
  count = var.voice_gpu_enabled ? 1 : 0

  role       = aws_iam_role.ecs_gpu_instance[0].name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/service-role/AmazonEC2ContainerServiceforEC2Role"
}

resource "aws_iam_instance_profile" "ecs_gpu_instance" {
  count = var.voice_gpu_enabled ? 1 : 0

  name = "${var.app_name}-ecs-gpu-instance"
  role = aws_iam_role.ecs_gpu_instance[0].name

  tags = {
    Name = "${var.app_name}-ecs-gpu-instance"
  }
}

resource "aws_launch_template" "ecs_gpu" {
  count = var.voice_gpu_enabled ? 1 : 0

  name_prefix            = "${var.app_name}-ecs-gpu-"
  image_id               = data.aws_ssm_parameter.ecs_gpu_ami[0].value
  vpc_security_group_ids = [aws_security_group.worker.id]

  iam_instance_profile {
    name = aws_iam_instance_profile.ecs_gpu_instance[0].name
  }

  user_data = base64encode(<<-EOT
    #!/bin/bash
    echo 'ECS_CLUSTER=${aws_ecs_cluster.this.name}' >> /etc/ecs/ecs.config
    echo 'ECS_ENABLE_GPU_SUPPORT=true' >> /etc/ecs/ecs.config
  EOT
  )

  metadata_options {
    http_endpoint = "enabled"
    http_tokens   = "required"
    # Bridge-mode containers share the host network. Keep the hop limit at 1
    # so they cannot reach IMDS and read the container-instance role credentials.
    http_put_response_hop_limit = 1
  }

  tag_specifications {
    resource_type = "instance"

    tags = {
      Name = "${var.app_name}-ecs-gpu"
    }
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_autoscaling_group" "ecs_gpu" {
  count = var.voice_gpu_enabled ? 1 : 0

  name                  = "${var.app_name}-ecs-gpu"
  min_size              = 0
  max_size              = var.voice_gpu_max_instances
  desired_capacity      = 0
  protect_from_scale_in = true
  vpc_zone_identifier   = aws_subnet.public[*].id

  mixed_instances_policy {
    instances_distribution {
      on_demand_allocation_strategy            = "prioritized"
      on_demand_base_capacity                  = 0
      on_demand_percentage_above_base_capacity = 100
    }

    launch_template {
      launch_template_specification {
        launch_template_id = aws_launch_template.ecs_gpu[0].id
        version            = "$Latest"
      }

      dynamic "override" {
        for_each = var.voice_gpu_instance_types
        content {
          instance_type = override.value
        }
      }
    }
  }

  tag {
    key                 = "AmazonECSManaged"
    value               = ""
    propagate_at_launch = true
  }

  tag {
    key                 = "Name"
    value               = "${var.app_name}-ecs-gpu"
    propagate_at_launch = true
  }

  lifecycle {
    # ECS managed scaling owns desired_capacity after creation.
    ignore_changes = [desired_capacity]
  }
}

resource "aws_ecs_capacity_provider" "gpu" {
  count = var.voice_gpu_enabled ? 1 : 0

  name = "${var.app_name}-gpu"

  auto_scaling_group_provider {
    auto_scaling_group_arn         = aws_autoscaling_group.ecs_gpu[0].arn
    managed_termination_protection = "ENABLED"

    managed_scaling {
      status                    = "ENABLED"
      target_capacity           = 100
      minimum_scaling_step_size = 1
      maximum_scaling_step_size = var.voice_gpu_max_instances
      instance_warmup_period    = var.voice_gpu_startup_seconds
    }
  }

  tags = {
    Name = "${var.app_name}-gpu"
  }
}

resource "aws_ecs_cluster_capacity_providers" "this" {
  cluster_name = aws_ecs_cluster.this.name

  capacity_providers = concat(
    ["FARGATE", "FARGATE_SPOT"],
    var.voice_gpu_enabled ? [aws_ecs_capacity_provider.gpu[0].name] : [],
  )

  default_capacity_provider_strategy {
    capacity_provider = "FARGATE"
    weight            = 1
  }
}

resource "aws_ecs_task_definition" "voice_inference_gpu" {
  count = var.voice_gpu_enabled ? 1 : 0

  family                   = "${var.app_name}-voice-inference-gpu"
  network_mode             = "bridge"
  requires_compatibilities = ["EC2"]
  cpu                      = "3072"
  memory                   = "14336"
  execution_role_arn       = aws_iam_role.ecs_task_execution.arn
  task_role_arn            = aws_iam_role.ecs_task.arn

  container_definitions = jsonencode([
    {
      name      = "voice-inference"
      image     = "${aws_ecr_repository.images["voice-inference-gpu"].repository_url}:${coalesce(var.voice_inference_gpu_image_tag, var.voice_inference_image_tag)}"
      essential = true
      command   = ["python", "-m", "voice_inference.worker"]
      cpu       = 3072
      memory    = 14336

      resourceRequirements = [
        { type = "GPU", value = "1" },
      ]

      environment = [
        { name = "CLOUD_PROVIDER", value = "aws" },
        { name = "JOB_STORE", value = "dynamodb" },
        { name = "AWS_REGION", value = var.aws_region },
        # Fargate sets AWS_DEFAULT_REGION, which boto3 reads; EC2 tasks don't,
        # and bridge networking can't reach instance metadata to find it.
        { name = "AWS_DEFAULT_REGION", value = var.aws_region },
        { name = "DYNAMODB_TABLE", value = aws_dynamodb_table.voice_jobs.name },
        { name = "ECHOFORGE_SAMPLES_BUCKET", value = aws_s3_bucket.samples.id },
        { name = "VOICE_SAMPLE_MAX_BYTES", value = tostring(var.voice_sample_max_bytes) },
        { name = "MODEL_BUCKET", value = local.model_bucket_uri },
        { name = "JOB_EVENTS_QUEUE_URL", value = aws_sqs_queue.job_events.url },
        { name = "VOICE_DEVICE", value = "cuda" },
        { name = "TORCH_NUM_THREADS", value = "2" },
        { name = "PYTHONPATH", value = "/app/src" },
        { name = "MODEL_DIR", value = "/models" },
        { name = "HF_HUB_OFFLINE", value = "1" },
        { name = "TRANSFORMERS_OFFLINE", value = "1" },
        { name = "VOICE_JOB_HEARTBEAT_SECONDS", value = tostring(local.voice_job_heartbeat_seconds) },
        { name = "JOB_EVENT_MIN_INTERVAL_SECONDS", value = "3" },
      ]

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.this["voice_inference_gpu"].name
          "awslogs-region"        = var.aws_region
          "awslogs-stream-prefix" = "ecs"
        }
      }
    }
  ])

  tags = {
    Name = "${var.app_name}-voice-inference-gpu"
  }
}
