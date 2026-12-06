locals {
  upload_r2_preferred = local.prod_asset_sync && var.asset_upload_prefer_archive_enabled
  sync_upload_r2_name = "${local.name_prefix}-sync-upload-r2"
}

resource "aws_iam_role" "sync_upload_r2" {
  count              = local.upload_r2_preferred ? 1 : 0
  name               = "${local.sync_upload_r2_name}-role"
  assume_role_policy = aws_iam_role.upload_r2_preview[0].assume_role_policy
  tags               = local.tags
}

resource "aws_iam_role_policy" "sync_upload_r2" {
  count = local.upload_r2_preferred ? 1 : 0
  name  = local.sync_upload_r2_name
  role  = aws_iam_role.sync_upload_r2[0].id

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
        Action   = ["dynamodb:GetItem", "dynamodb:BatchWriteItem"]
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
      },
      {
        Effect = "Allow"
        Action = ["batch:SubmitJob"]
        Resource = [
          aws_batch_job_queue.sync_and_upload.arn,
          aws_batch_job_definition.sync_upload.arn_prefix,
          "${aws_batch_job_definition.sync_upload.arn_prefix}:*"
        ]
      }
    ]
  })
}
