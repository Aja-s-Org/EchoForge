data "aws_partition" "current" {}
data "aws_caller_identity" "current" {}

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

  deploy_role_name = "${var.app_name}-github-deploy"
  deploy_role_arn  = "arn:${data.aws_partition.current.partition}:iam::${data.aws_caller_identity.current.account_id}:role/${local.deploy_role_name}"

  # The deploy role can create roles and attach policies, so a compromised
  # release workflow could otherwise escalate itself to admin. Every role it
  # creates must carry this boundary, it cannot change itself or the boundary,
  # and it can only attach policies we explicitly approve.
  permissions_boundary_name = "${var.app_name}-permissions-boundary"
  permissions_boundary_arn  = "arn:${data.aws_partition.current.partition}:iam::${data.aws_caller_identity.current.account_id}:policy/${local.permissions_boundary_name}"

  managed_role_arn_pattern             = "arn:${data.aws_partition.current.partition}:iam::${data.aws_caller_identity.current.account_id}:role/${var.app_name}-*"
  managed_policy_arn_pattern           = "arn:${data.aws_partition.current.partition}:iam::${data.aws_caller_identity.current.account_id}:policy/${var.app_name}-*"
  managed_instance_profile_arn_pattern = "arn:${data.aws_partition.current.partition}:iam::${data.aws_caller_identity.current.account_id}:instance-profile/${var.app_name}-*"

  deploy_attachable_policy_arns = [
    "arn:${data.aws_partition.current.partition}:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy",
    "arn:${data.aws_partition.current.partition}:iam::aws:policy/service-role/AmazonEC2ContainerServiceforEC2Role",
  ]
}

# Caps the permissions of any role the deploy workflow creates. It allows the
# AWS services EchoForge uses, but no IAM/Organizations/Account administration.
data "aws_iam_policy_document" "permissions_boundary" {
  statement {
    sid    = "AllowNonIamServices"
    effect = "Allow"

    not_actions = [
      "iam:*",
      "organizations:*",
      "account:*",
    ]

    resources = ["*"]
  }

  statement {
    sid    = "AllowSafeIam"
    effect = "Allow"

    actions = [
      "iam:CreateServiceLinkedRole",
      "iam:DeleteServiceLinkedRole",
      "iam:GetInstanceProfile",
      "iam:GetPolicy",
      "iam:GetPolicyVersion",
      "iam:GetRole",
      "iam:GetRolePolicy",
      "iam:ListAttachedRolePolicies",
      "iam:ListInstanceProfileTags",
      "iam:ListInstanceProfiles",
      "iam:ListInstanceProfilesForRole",
      "iam:ListPolicyTags",
      "iam:ListPolicyVersions",
      "iam:ListRolePolicies",
      "iam:ListRoleTags",
      "iam:ListRoles",
      "iam:PassRole",
    ]

    resources = ["*"]
  }
}

resource "aws_iam_policy" "permissions_boundary" {
  name        = local.permissions_boundary_name
  description = "Caps roles created by the EchoForge deploy workflow"
  policy      = data.aws_iam_policy_document.permissions_boundary.json

  tags = {
    Name = local.permissions_boundary_name
  }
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
  name               = local.deploy_role_name
  description        = "EchoForge release workflow (#80): applies this configuration and pushes images"
  assume_role_policy = data.aws_iam_policy_document.deploy_assume_role.json

  tags = {
    Name = local.deploy_role_name
  }
}

# Terraform manages the whole stack, including IAM roles for ECS tasks and
# instances, so the deploy identity needs broad service access. PowerUserAccess
# excludes IAM; the policy below
# adds only the IAM actions Terraform needs. The deploy role is not bounded by
# the permissions boundary because that boundary blocks the IAM writes Terraform
# needs (CreateRole, PutRolePolicy, OIDC reads). Instead, explicit denies below
# prevent the role from escalating itself or weakening the boundary.
resource "aws_iam_role_policy_attachment" "deploy_power_user" {
  role       = aws_iam_role.deploy.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/PowerUserAccess"
}

data "aws_iam_policy_document" "deploy_terraform" {
  # The deploy role must never be able to change its own permissions. All IAM
  # actions except read-only Get*/List* on itself are denied, so it cannot
  # attach policies, edit trust, add inline policies, or set a boundary.
  statement {
    sid    = "DenyEscalatingOwnRole"
    effect = "Deny"

    not_actions = [
      "iam:Get*",
      "iam:List*",
    ]

    resources = [local.deploy_role_arn]
  }

  # The boundary is the cap on every role the deploy workflow creates. The
  # deploy role may read it, but cannot weaken or replace it.
  statement {
    sid    = "DenyWeakeningPermissionsBoundary"
    effect = "Deny"

    actions = [
      "iam:CreatePolicyVersion",
      "iam:DeletePolicy",
      "iam:DeletePolicyVersion",
      "iam:SetDefaultPolicyVersion",
    ]

    resources = [local.permissions_boundary_arn]
  }

  # Roles the deploy workflow creates must always have the permissions boundary.
  # It cannot create or modify its own role, so it cannot remove the boundary
  # from itself or grant itself new permissions directly.
  statement {
    sid    = "CreateManagedRoles"
    effect = "Allow"

    actions = [
      "iam:CreateRole",
      "iam:TagRole",
    ]

    resources = [local.managed_role_arn_pattern]

    condition {
      test     = "StringEquals"
      variable = "iam:PermissionsBoundary"
      values   = [local.permissions_boundary_arn]
    }

    condition {
      test     = "StringNotEquals"
      variable = "aws:ResourceArn"
      values   = [local.deploy_role_arn]
    }
  }

  statement {
    sid    = "ManageManagedRoles"
    effect = "Allow"

    actions = [
      "iam:DeleteRole",
      "iam:DeleteRolePolicy",
      "iam:GetRole",
      "iam:GetRolePolicy",
      "iam:ListAttachedRolePolicies",
      "iam:ListRolePolicies",
      "iam:ListRoleTags",
      "iam:PutRolePolicy",
      "iam:TagRole",
      "iam:UntagRole",
      "iam:UpdateAssumeRolePolicy",
      "iam:UpdateRole",
      "iam:UpdateRoleDescription",
    ]

    resources = [local.managed_role_arn_pattern]

    condition {
      test     = "StringNotEquals"
      variable = "aws:ResourceArn"
      values   = [local.deploy_role_arn]
    }
  }

  # The boundary can be set or removed only if the resulting boundary is the one
  # we own. The deploy role cannot touch its own boundary, and the boundary
  # policy itself cannot be modified through the wildcard managed-policy grant.
  statement {
    sid    = "ManageRoleBoundary"
    effect = "Allow"

    actions = [
      "iam:DeleteRolePermissionsBoundary",
      "iam:PutRolePermissionsBoundary",
    ]

    resources = [local.managed_role_arn_pattern]

    condition {
      test     = "StringEquals"
      variable = "iam:PermissionsBoundary"
      values   = [local.permissions_boundary_arn]
    }

    condition {
      test     = "StringNotEquals"
      variable = "aws:ResourceArn"
      values   = [local.deploy_role_arn]
    }
  }

  statement {
    sid    = "AttachApprovedPolicies"
    effect = "Allow"

    actions = [
      "iam:AttachRolePolicy",
      "iam:DetachRolePolicy",
    ]

    resources = [local.managed_role_arn_pattern]

    condition {
      test     = "ArnLike"
      variable = "iam:PolicyArn"
      values   = concat([local.managed_policy_arn_pattern], local.deploy_attachable_policy_arns)
    }

    condition {
      test     = "StringNotEquals"
      variable = "aws:ResourceArn"
      values   = [local.deploy_role_arn]
    }
  }

  statement {
    sid    = "ManageManagedPolicies"
    effect = "Allow"

    actions = [
      "iam:CreatePolicy",
      "iam:CreatePolicyVersion",
      "iam:DeletePolicy",
      "iam:DeletePolicyVersion",
      "iam:GetPolicy",
      "iam:GetPolicyVersion",
      "iam:ListPolicyTags",
      "iam:ListPolicyVersions",
      "iam:TagPolicy",
      "iam:UntagPolicy",
    ]

    resources = [local.managed_policy_arn_pattern]

    condition {
      test     = "StringNotEquals"
      variable = "aws:ResourceArn"
      values   = [local.permissions_boundary_arn]
    }
  }

  statement {
    sid    = "ReadPermissionsBoundary"
    effect = "Allow"

    actions = [
      "iam:GetPolicy",
      "iam:GetPolicyVersion",
      "iam:ListPolicyTags",
      "iam:ListPolicyVersions",
    ]

    resources = [local.permissions_boundary_arn]
  }

  statement {
    sid    = "ManageManagedInstanceProfiles"
    effect = "Allow"

    actions = [
      "iam:AddRoleToInstanceProfile",
      "iam:CreateInstanceProfile",
      "iam:DeleteInstanceProfile",
      "iam:GetInstanceProfile",
      "iam:ListInstanceProfileTags",
      "iam:ListInstanceProfilesForRole",
      "iam:RemoveRoleFromInstanceProfile",
      "iam:TagInstanceProfile",
      "iam:UntagInstanceProfile",
    ]

    resources = [local.managed_instance_profile_arn_pattern]
  }

  statement {
    sid    = "PassManagedRoles"
    effect = "Allow"

    actions   = ["iam:PassRole"]
    resources = [local.managed_role_arn_pattern]

    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      # Clone workers (#76, #73), the sweep schedule (#75) and the API
      # Lambda (#78).
      values = [
        "ecs-tasks.amazonaws.com",
        "ec2.amazonaws.com",
        "scheduler.amazonaws.com",
        "lambda.amazonaws.com",
      ]
    }
  }

  # The deploy role manages itself as a Terraform resource, but it must not be
  # able to change its own permissions. Read-only access lets plan/apply refresh
  # state without opening an escalation path.
  statement {
    sid    = "ReadOwnDeployRole"
    effect = "Allow"

    actions = [
      "iam:GetRole",
      "iam:GetRolePolicy",
      "iam:ListAttachedRolePolicies",
      "iam:ListRolePolicies",
      "iam:ListRoleTags",
    ]

    resources = [local.deploy_role_arn]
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
      # email.cognito-idp: AWSServiceRoleForAmazonCognitoIdpEmailService,
      # which Cognito creates when cognito_ses_email first points the user
      # pool at SES (#147). It can only send email (ses:SendEmail and
      # ses:SendRawEmail). The deploy role's other Cognito and SES calls are
      # covered by PowerUserAccess, and no role is passed, so nothing else
      # is needed.
      values = [
        "autoscaling.amazonaws.com",
        "ecs.amazonaws.com",
        "ecs.application-autoscaling.amazonaws.com",
        "elasticloadbalancing.amazonaws.com",
        "email.cognito-idp.amazonaws.com",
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
