# ECS Fargate clone workers (#76). Each clone runs as one task per part, so a
# split clone is one task per part rather than one multi-task execution. The API
# calls RunTask for every part and records the task ARNs on the job; the sweep
# stops them with StopTask when a lease expires.
resource "aws_ecs_cluster" "this" {
  name = var.app_name

  setting {
    name  = "containerInsights"
    value = "disabled"
  }

  tags = {
    Name = "${var.app_name}-ecs"
  }
}

resource "aws_iam_role" "ecs_task_execution" {
  name                 = "${var.app_name}-ecs-task-execution"
  description          = "ECS task execution role for EchoForge clone workers"
  assume_role_policy   = data.aws_iam_policy_document.ecs_task_assume_role.json
  permissions_boundary = aws_iam_policy.permissions_boundary.arn

  tags = {
    Name = "${var.app_name}-ecs-task-execution"
  }
}

resource "aws_iam_role_policy_attachment" "ecs_task_execution" {
  role       = aws_iam_role.ecs_task_execution.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role" "ecs_task" {
  name                 = "${var.app_name}-ecs-task"
  description          = "Task role for EchoForge clone workers"
  assume_role_policy   = data.aws_iam_policy_document.ecs_task_assume_role.json
  permissions_boundary = aws_iam_policy.permissions_boundary.arn

  tags = {
    Name = "${var.app_name}-ecs-task"
  }
}

resource "aws_iam_role_policy_attachment" "ecs_task_storage" {
  role       = aws_iam_role.ecs_task.name
  policy_arn = aws_iam_policy.storage_worker.arn
}

resource "aws_iam_role_policy_attachment" "ecs_task_dynamodb" {
  role       = aws_iam_role.ecs_task.name
  policy_arn = aws_iam_policy.dynamodb_worker.arn
}

resource "aws_iam_role_policy_attachment" "ecs_task_queue" {
  role       = aws_iam_role.ecs_task.name
  policy_arn = aws_iam_policy.queue_worker.arn
}

data "aws_iam_policy_document" "ecs_task_assume_role" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

# The API Lambda (#78) calls RunTask and StopTask. The task and execution roles
# are passable only to ECS, and task ARNs are scoped to this cluster.
data "aws_iam_policy_document" "ecs_api" {
  statement {
    sid     = "RunCloneTasks"
    actions = ["ecs:RunTask"]
    resources = [
      "arn:${data.aws_partition.current.partition}:ecs:${var.aws_region}:${data.aws_caller_identity.current.account_id}:task-definition/${var.app_name}-voice-inference:*",
      "arn:${data.aws_partition.current.partition}:ecs:${var.aws_region}:${data.aws_caller_identity.current.account_id}:task-definition/${var.app_name}-voice-inference-gpu:*",
    ]

    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [aws_ecs_cluster.this.arn]
    }
  }

  statement {
    sid     = "StopCloneTasks"
    actions = ["ecs:StopTask"]
    resources = [
      "arn:${data.aws_partition.current.partition}:ecs:${var.aws_region}:${data.aws_caller_identity.current.account_id}:task/${aws_ecs_cluster.this.name}/*",
    ]
  }

  statement {
    sid       = "ListGpuCapacityInstances"
    actions   = ["ecs:ListContainerInstances"]
    resources = [aws_ecs_cluster.this.arn]
  }

  statement {
    sid = "DescribeGpuCapacityAndTasks"
    actions = [
      "ecs:DescribeContainerInstances",
      "ecs:DescribeTasks",
    ]
    resources = [
      "arn:${data.aws_partition.current.partition}:ecs:${var.aws_region}:${data.aws_caller_identity.current.account_id}:container-instance/${aws_ecs_cluster.this.name}/*",
      "arn:${data.aws_partition.current.partition}:ecs:${var.aws_region}:${data.aws_caller_identity.current.account_id}:task/${aws_ecs_cluster.this.name}/*",
    ]

    condition {
      test     = "ArnEquals"
      variable = "ecs:cluster"
      values   = [aws_ecs_cluster.this.arn]
    }
  }

  statement {
    sid     = "PassTaskRoles"
    actions = ["iam:PassRole"]
    resources = [
      aws_iam_role.ecs_task.arn,
      aws_iam_role.ecs_task_execution.arn,
    ]

    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_policy" "ecs_api" {
  name        = "${var.app_name}-ecs-api"
  description = "EchoForge API access to run and stop ECS clone tasks"
  policy      = data.aws_iam_policy_document.ecs_api.json

  tags = {
    Name = "${var.app_name}-ecs-api"
  }
}

resource "aws_ecs_task_definition" "voice_inference_cpu" {
  family                   = "${var.app_name}-voice-inference"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = "4096"
  memory                   = "16384"
  execution_role_arn       = aws_iam_role.ecs_task_execution.arn
  task_role_arn            = aws_iam_role.ecs_task.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.voice_cpu_architecture
  }

  # ~3 GB of models plus working room; Fargate charges above 20 GiB.
  # Models are copied from S3 at startup (about 10 s); Mountpoint for S3 needs
  # FUSE, which Fargate doesn't support (#104).
  ephemeral_storage {
    size_in_gib = 30
  }

  container_definitions = jsonencode([
    {
      name = "voice-inference"
      # ECR repositories are immutable; the release workflow (#80) deploys the
      # image's inputs-<hash> tag (#143), unchanged while its inputs are.
      image     = "${aws_ecr_repository.images["voice-inference"].repository_url}:${var.voice_inference_image_tag}"
      essential = true
      command   = ["python", "-m", "voice_inference.worker"]

      environment = [
        { name = "CLOUD_PROVIDER", value = "aws" },
        { name = "JOB_STORE", value = "dynamodb" },
        { name = "AWS_REGION", value = var.aws_region },
        { name = "DYNAMODB_TABLE", value = aws_dynamodb_table.voice_jobs.name },
        { name = "ECHOFORGE_SAMPLES_BUCKET", value = aws_s3_bucket.samples.id },
        { name = "VOICE_SAMPLE_MAX_BYTES", value = tostring(var.voice_sample_max_bytes) },
        { name = "MODEL_BUCKET", value = local.model_bucket_uri },
        { name = "JOB_EVENTS_QUEUE_URL", value = aws_sqs_queue.job_events.url },
        { name = "VOICE_DEVICE", value = "cpu" },
        { name = "TORCH_NUM_THREADS", value = "4" },
        { name = "PYTHONPATH", value = "/app/src" },
        { name = "MODEL_DIR", value = "/models" },
        { name = "HF_HUB_OFFLINE", value = "1" },
        { name = "TRANSFORMERS_OFFLINE", value = "1" },
        { name = "VOICE_JOB_HEARTBEAT_SECONDS", value = tostring(local.voice_job_heartbeat_seconds) },
        { name = "JOB_EVENT_MIN_INTERVAL_SECONDS", value = "3" },
        { name = "PORT", value = "8080" },
      ]

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.this["voice_inference"].name
          "awslogs-region"        = var.aws_region
          "awslogs-stream-prefix" = "ecs"
        }
      }
    }
  ])

  tags = {
    Name = "${var.app_name}-voice-inference"
  }
}
