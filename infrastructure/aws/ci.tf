data "aws_partition" "current" {}

# GitHub Actions exchanges its short-lived OIDC token for AWS credentials, so
# no long-lived AWS keys live in GitHub secrets. There can only be one provider
# per URL per account: if the account already has a GitHub provider, import it
# instead (see README.md).
resource "aws_iam_openid_connect_provider" "github" {
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]

  tags = {
    Name = "${var.app_name}-github"
  }
}

locals {
  # A release tag push has sub repo:owner/name:ref:refs/tags/vX.Y.Z.
  github_deploy_subjects = [for ref in var.github_deploy_refs : "repo:${var.github_repository}:${ref}"]
}

data "aws_iam_policy_document" "deploy_assume_role" {
  statement {
    sid     = "GitHubActionsRelease"
    effect  = "Allow"
    actions = ["sts:AssumeRoleWithWebIdentity"]

    principals {
      type        = "Federated"
      identifiers = [aws_iam_openid_connect_provider.github.arn]
    }

    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }

    condition {
      test     = "StringLike"
      variable = "token.actions.githubusercontent.com:sub"
      values   = local.github_deploy_subjects
    }
  }
}

resource "aws_iam_role" "deploy" {
  name        = "${var.app_name}-github-deploy"
  description = "EchoForge release workflow (#80): applies this configuration and pushes images"

  assume_role_policy = data.aws_iam_policy_document.deploy_assume_role.json

  tags = {
    Name = "${var.app_name}-github-deploy"
  }
}

# Terraform manages the whole stack, including IAM roles for ECS tasks and
# instances, so the deploy identity needs broad service access like the GCP
# deploy service account did. PowerUserAccess excludes IAM; the policy below
# adds only the IAM actions Terraform needs, limited to EchoForge names.
resource "aws_iam_role_policy_attachment" "deploy_power_user" {
  role       = aws_iam_role.deploy.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/PowerUserAccess"
}

data "aws_iam_policy_document" "deploy_terraform" {
  statement {
    sid    = "ManageEchoForgeIdentities"
    effect = "Allow"

    actions = [
      "iam:AddRoleToInstanceProfile",
      "iam:AttachRolePolicy",
      "iam:CreateInstanceProfile",
      "iam:CreatePolicy",
      "iam:CreatePolicyVersion",
      "iam:CreateRole",
      "iam:DeleteInstanceProfile",
      "iam:DeletePolicy",
      "iam:DeletePolicyVersion",
      "iam:DeleteRole",
      "iam:DeleteRolePolicy",
      "iam:DetachRolePolicy",
      "iam:GetInstanceProfile",
      "iam:GetPolicy",
      "iam:GetPolicyVersion",
      "iam:GetRole",
      "iam:GetRolePolicy",
      "iam:ListAttachedRolePolicies",
      "iam:ListInstanceProfileTags",
      "iam:ListInstanceProfilesForRole",
      "iam:ListPolicyTags",
      "iam:ListPolicyVersions",
      "iam:ListRolePolicies",
      "iam:ListRoleTags",
      "iam:PassRole",
      "iam:PutRolePolicy",
      "iam:RemoveRoleFromInstanceProfile",
      "iam:TagInstanceProfile",
      "iam:TagPolicy",
      "iam:TagRole",
      "iam:UntagInstanceProfile",
      "iam:UntagPolicy",
      "iam:UntagRole",
      "iam:UpdateAssumeRolePolicy",
      "iam:UpdateRole",
      "iam:UpdateRoleDescription",
    ]

    resources = [
      "arn:${data.aws_partition.current.partition}:iam::*:role/${var.app_name}*",
      "arn:${data.aws_partition.current.partition}:iam::*:policy/${var.app_name}*",
      "arn:${data.aws_partition.current.partition}:iam::*:instance-profile/${var.app_name}*",
    ]
  }

  # The provider is part of this configuration, so the deploy role must be
  # able to manage it, including creating it on the first apply run by an
  # administrator who later switches to the role.
  statement {
    sid    = "ManageGitHubOIDCProvider"
    effect = "Allow"

    actions = [
      "iam:AddClientIDToOpenIDConnectProvider",
      "iam:CreateOpenIDConnectProvider",
      "iam:DeleteOpenIDConnectProvider",
      "iam:GetOpenIDConnectProvider",
      "iam:ListOpenIDConnectProviderTags",
      "iam:ListOpenIDConnectProviders",
      "iam:RemoveClientIDFromOpenIDConnectProvider",
      "iam:TagOpenIDConnectProvider",
      "iam:UntagOpenIDConnectProvider",
      "iam:UpdateOpenIDConnectProviderThumbprint",
    ]

    resources = ["*"]
  }

  statement {
    sid    = "CreateServiceLinkedRoles"
    effect = "Allow"

    actions   = ["iam:CreateServiceLinkedRole"]
    resources = ["*"]

    condition {
      test     = "StringLike"
      variable = "iam:AWSServiceName"
      values = [
        "autoscaling.amazonaws.com",
        "ecs.amazonaws.com",
        "ecs.application-autoscaling.amazonaws.com",
        "elasticloadbalancing.amazonaws.com",
      ]
    }
  }

  statement {
    sid       = "ReadOwnIdentity"
    effect    = "Allow"
    actions   = ["sts:GetCallerIdentity"]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "deploy_terraform" {
  name   = "${var.app_name}-deploy-terraform"
  role   = aws_iam_role.deploy.id
  policy = data.aws_iam_policy_document.deploy_terraform.json
}
