locals {
  asset_dispatch_name = "${local.name_prefix}-asset-dispatch"
}

data "archive_file" "asset_dispatch" {
  count       = local.asset_incremental ? 1 : 0
  type        = "zip"
  source_file = "${path.module}/asset_dispatch.py"
  output_path = "${path.module}/.terraform/asset-dispatch.zip"
}

resource "aws_cloudwatch_log_group" "asset_dispatch" {
  count             = local.asset_incremental ? 1 : 0
  name              = "/aws/lambda/${local.asset_dispatch_name}"
  retention_in_days = 14
  tags              = local.tags
}

resource "aws_iam_role" "asset_dispatch" {
  count = local.asset_incremental ? 1 : 0
  name  = local.asset_dispatch_name
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
  tags = local.tags
}

resource "aws_iam_role_policy" "asset_dispatch" {
  count = local.asset_incremental ? 1 : 0
  name  = "dispatch-ready-assets"
  role  = aws_iam_role.asset_dispatch[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Action    = "dynamodb:Query"
        Resource  = aws_dynamodb_table.asset_references[0].arn
        Condition = local.asset_collection_queue_partitions
      },
      {
        Effect = "Allow"
        Action = "batch:SubmitJob"
        Resource = [
          aws_batch_job_queue.main.arn,
          aws_batch_job_definition.asset_incremental[0].arn,
          aws_batch_job_definition.asset_report_incremental[0].arn
        ]
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.asset_dispatch[0].arn}:*"
      }
    ]
  })
}

resource "aws_lambda_function" "asset_dispatch" {
  count            = local.asset_incremental ? 1 : 0
  function_name    = local.asset_dispatch_name
  role             = aws_iam_role.asset_dispatch[0].arn
  handler          = "asset_dispatch.handler"
  runtime          = "python3.12"
  filename         = data.archive_file.asset_dispatch[0].output_path
  source_code_hash = data.archive_file.asset_dispatch[0].output_base64sha256
  timeout          = 30
  environment {
    variables = {
      REFERENCE_TABLE = aws_dynamodb_table.asset_references[0].name
      JOB_QUEUE       = aws_batch_job_queue.main.arn
      PHOTO_JOB       = aws_batch_job_definition.asset_incremental[0].arn
      REPORT_JOB      = aws_batch_job_definition.asset_report_incremental[0].arn
    }
  }
  depends_on = [aws_iam_role_policy.asset_dispatch]
  tags       = local.tags
}
