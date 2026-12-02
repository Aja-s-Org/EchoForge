locals {
  ecr_repositories = [
    "backend-api",
    "voice-inference",
    "voice-inference-gpu",
  ]
}

resource "aws_ecr_repository" "images" {
  for_each = toset(local.ecr_repositories)

  name                 = "${var.app_name}/${each.value}"
  image_tag_mutability = "IMMUTABLE"

  # teardown must be able to remove a repository that still holds an image.
  force_delete = true

  image_scanning_configuration {
    scan_on_push = true
  }

  encryption_configuration {
    encryption_type = "AES256"
  }

  tags = {
    Name = "${var.app_name}/${each.value}"
  }
}

# Release tags look like v0.1.0-alpha.8. Keep the newest N per repository and
# drop untagged layers left behind by rebuilds.
resource "aws_ecr_lifecycle_policy" "images" {
  for_each = aws_ecr_repository.images

  repository = each.value.name

  policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "Keep the last ${var.ecr_release_images_to_keep} release images"
        selection = {
          tagStatus     = "tagged"
          tagPrefixList = ["v"]
          countType     = "imageCountMoreThan"
          countNumber   = var.ecr_release_images_to_keep
        }
        action = {
          type = "expire"
        }
      },
      {
        rulePriority = 2
        description  = "Expire untagged images after 7 days"
        selection = {
          tagStatus   = "untagged"
          countType   = "sinceImagePushed"
          countNumber = 7
          countUnit   = "days"
        }
        action = {
          type = "expire"
        }
      },
    ]
  })
}
