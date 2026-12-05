locals {
  upload_r2_preview_name = "${local.name_prefix}-upload-r2-preview"
}

resource "aws_secretsmanager_secret" "upload_r2" {
  count       = local.prod_asset_sync ? 1 : 0
  name        = "${local.name_prefix}-upload-r2"
  description = "Read-only R2 credentials for ${local.upload_r2_preview_name}."
  tags        = local.tags
}

resource "aws_iam_role" "upload_r2_preview" {
  count = local.prod_asset_sync ? 1 : 0
  name  = "${local.upload_r2_preview_name}-role"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = {
        StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.asset_backfill[0].account_id }
        ArnLike      = { "aws:SourceArn" = "arn:aws:ecs:${var.region}:${data.aws_caller_identity.asset_backfill[0].account_id}:*" }
      }
    }]
  })
  tags = local.tags
}

resource "aws_iam_role_policy" "upload_r2_preview" {
  count = local.prod_asset_sync ? 1 : 0
  name  = local.upload_r2_preview_name
  role  = aws_iam_role.upload_r2_preview[0].name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = ["secretsmanager:DescribeSecret", "secretsmanager:GetSecretValue"]
        Resource = [
          aws_secretsmanager_secret.app_sensitive.arn,
          aws_secretsmanager_secret.upload_r2[0].arn
        ]
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem"]
        Resource = aws_dynamodb_table.cars.arn
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:Query"]
        Resource = "${aws_dynamodb_table.cars.arn}/index/assignedUserId-index"
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:BatchGetItem"]
        Resource = aws_dynamodb_table.asset_references[0].arn
      }
    ]
  })
}

resource "aws_batch_job_definition" "upload_r2_preview" {
  count                 = local.prod_asset_sync ? 1 : 0
  name                  = "${local.upload_r2_preview_name}-job"
  type                  = "container"
  platform_capabilities = ["FARGATE"]
  container_properties = jsonencode(merge(local.container_properties, {
    jobRoleArn = aws_iam_role.upload_r2_preview[0].arn
    command    = ["--job=sync-upload", "--next=false"]
    environment = [{
      name  = "SPRING_PROFILES_ACTIVE"
      value = "prod,upload-r2-preview"
    }]
  }))

  retry_strategy {
    attempts = 1
  }

  timeout {
    attempt_duration_seconds = 600
  }

  tags = local.tags
}
