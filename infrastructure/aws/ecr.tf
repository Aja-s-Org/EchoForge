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

# The release workflow tags each image inputs-<hash> (#143) plus the release
# tags (v0.1.0-alpha.N) of every release that shipped it, and only pushes an
# image when its inputs change. So:
#   1. keep the newest N inputs-* images by push time. The deployed image is the
#      newest push unless a later deploy failed after pushing, or a rollback
#      went back further than N image changes (it then rebuilds the image from
#      that release's checkout). An image that matches a higher-priority rule's
#      tag filter can't be expired by a lower-priority rule, so rule 2 never
#      expires an inputs-* image, however many release tags it carries;
#   2. keep the newest N images with a v* tag. This only expires images pushed
#      before #143, which have no inputs-* tag; they drop out once N newer
#      images are pushed;
#   3. drop untagged layers left behind by rebuilds.
resource "aws_ecr_lifecycle_policy" "images" {
  for_each = aws_ecr_repository.images

  repository = each.value.name

  policy = jsonencode({
    rules = [
      {
        rulePriority = 1
        description  = "Keep the last ${var.ecr_release_images_to_keep} images built by the release workflow"
        selection = {
          tagStatus     = "tagged"
          tagPrefixList = ["inputs-"]
          countType     = "imageCountMoreThan"
          countNumber   = var.ecr_release_images_to_keep
        }
        action = {
          type = "expire"
        }
      },
      {
        rulePriority = 2
        description  = "Keep the last ${var.ecr_release_images_to_keep} release images from before content-hash tags"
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
        rulePriority = 3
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
