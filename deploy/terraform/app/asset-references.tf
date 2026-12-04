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
      {
        Effect   = "Allow"
        Action   = ["dynamodb:Query", "dynamodb:DeleteItem"]
        Resource = aws_dynamodb_table.asset_references[0].arn
        Condition = {
          "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["asset-probe:*"] }
          Null                      = { "dynamodb:LeadingKeys" = "false" }
        }
      }
      ], var.asset_vehicle_lookup_enabled ? [
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:Scan"]
        Resource = aws_dynamodb_table.cars.arn
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:Query"]
        Resource = "${aws_dynamodb_table.cars.arn}/index/detailPageNum-index"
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
    image      = "${aws_ecr_repository.app.repository_url}:asset-sync"
    jobRoleArn = aws_iam_role.asset_sync[0].arn
    command    = ["--job=asset-sync", "--next=false"]
  }))

  retry_strategy {
    attempts = 1
  }

  timeout {
    attempt_duration_seconds = 1800
  }

  tags = local.tags
}
