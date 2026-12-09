locals {
  prod_asset_sync = var.environment == "prod" && var.asset_reference_table_enabled
}

resource "aws_secretsmanager_secret" "asset_r2" {
  count       = local.prod_asset_sync ? 1 : 0
  name        = "${local.name_prefix}-asset-r2"
  description = "Private R2 credentials for the ${local.name_prefix} asset sync job."

  tags = local.tags
}

resource "aws_dynamodb_table" "asset_references" {
  count                       = var.asset_reference_table_enabled ? 1 : 0
  name                        = "${local.name_prefix}-asset-references"
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "listingId"
  range_key                   = "referenceId"
  deletion_protection_enabled = true

  attribute {
    name = "listingId"
    type = "S"
  }

  attribute {
    name = "referenceId"
    type = "S"
  }

  point_in_time_recovery {
    enabled = true
  }

  tags = local.tags
}

resource "aws_iam_role" "asset_sync" {
  count              = var.asset_reference_table_enabled ? 1 : 0
  name               = "${local.name_prefix}-asset-sync-role"
  assume_role_policy = aws_iam_role.batch_job.assume_role_policy

  tags = local.tags
}

resource "aws_iam_role_policy" "asset_sync" {
  count = var.asset_reference_table_enabled ? 1 : 0
  name  = "${local.name_prefix}-asset-sync"
  role  = aws_iam_role.asset_sync[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = concat([
      {
        Effect   = "Allow"
        Action   = ["secretsmanager:DescribeSecret", "secretsmanager:GetSecretValue"]
        Resource = aws_secretsmanager_secret.app_sensitive.arn
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:PutItem"]
        Resource = aws_dynamodb_table.asset_references[0].arn
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:UpdateItem"]
        Resource = aws_dynamodb_table.asset_references[0].arn
        Condition = {
          "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["asset-backfill:*"] }
          Null                      = { "dynamodb:LeadingKeys" = "false" }
        }
      },
      ], var.environment == "dev" ? [
      {
        Effect   = "Allow"
        Action   = ["dynamodb:Query", "dynamodb:DeleteItem"]
        Resource = aws_dynamodb_table.asset_references[0].arn
        Condition = {
          "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["asset-probe:*"] }
          Null                      = { "dynamodb:LeadingKeys" = "false" }
        }
      }
      ] : [], [
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:Scan"]
        Resource = aws_dynamodb_table.cars.arn
      },
      ], var.asset_vehicle_lookup_enabled ? [
      {
        Effect   = "Allow"
        Action   = ["dynamodb:Query"]
        Resource = "${aws_dynamodb_table.cars.arn}/index/detailPageNum-index"
      }
      ] : [], local.prod_asset_sync ? [
      {
        Effect   = "Allow"
        Action   = ["secretsmanager:DescribeSecret", "secretsmanager:GetSecretValue"]
        Resource = aws_secretsmanager_secret.asset_r2[0].arn
      }
      ] : [], local.prod_asset_sync ? [
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:UpdateItem"]
        Resource = aws_dynamodb_table.asset_references[0].arn
        Condition = {
          "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["asset-request-gate:thebestcar", "asset-request-gate:inspection:carmodoo", "asset-request-gate:carmodoo:*"] }
          Null                      = { "dynamodb:LeadingKeys" = "false" }
        }
      }
      ] : [], local.prod_asset_sync ? [
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:BatchGetItem"]
        Resource = aws_dynamodb_table.asset_references[0].arn
        Condition = {
          "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["thebestcar:*", "asset-current:thebestcar:*", "asset-backfill:queued:*", "carmodoo:*", "asset-current:carmodoo:*"] }
          Null                      = { "dynamodb:LeadingKeys" = "false" }
        }
      }
      ] : [], local.prod_asset_sync ? [
      {
        Effect   = "Allow"
        Action   = ["dynamodb:Query", "dynamodb:UpdateItem", "dynamodb:DeleteItem"]
        Resource = aws_dynamodb_table.asset_references[0].arn
        Condition = {
          "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["asset-vehicle-queue:*"] }
          Null                      = { "dynamodb:LeadingKeys" = "false" }
        }
      }
    ] : [])
  })
}

resource "aws_batch_job_definition" "asset_sync" {
  count                 = var.asset_reference_table_enabled ? 1 : 0
  name                  = "${local.name_prefix}-asset-sync-job"
  type                  = "container"
  platform_capabilities = ["FARGATE"]
  container_properties = jsonencode(merge(local.container_properties, {
    image      = local.prod_asset_sync ? local.container_properties.image : "${aws_ecr_repository.app.repository_url}:asset-sync"
    jobRoleArn = aws_iam_role.asset_sync[0].arn
    command    = ["--job=asset-sync", "--next=false"]
    environment = local.prod_asset_sync ? [
      {
        name  = "SPRING_PROFILES_ACTIVE"
        value = "prod,asset-sync-prod"
      }
    ] : local.container_properties.environment
  }))

  retry_strategy {
    attempts = 1
  }

  timeout {
    attempt_duration_seconds = 1800
  }

  tags = local.tags
}

resource "aws_batch_job_definition" "asset_shard" {
  count                 = local.prod_asset_sync ? 1 : 0
  name                  = "${local.name_prefix}-asset-shard-job"
  type                  = "container"
  platform_capabilities = ["FARGATE"]
  container_properties = jsonencode(merge(local.container_properties, {
    jobRoleArn = aws_iam_role.asset_sync[0].arn
    command    = ["--job=asset-sync", "--next=false"]
    environment = [
      {
        name  = "SPRING_PROFILES_ACTIVE"
        value = "prod,asset-sync-prod"
      }
    ]
  }))

  retry_strategy {
    attempts = 1
  }

  timeout {
    attempt_duration_seconds = 5400
  }

  tags = local.tags
}
