locals {
  geo_refresh = local.asset_incremental && var.geo_auto_publish_enabled
  geo_name    = "${local.name_prefix}-geo-refresh"
}

resource "aws_cloudwatch_log_group" "geo_build" {
  count             = local.geo_refresh ? 1 : 0
  name              = "/aws/codebuild/${local.geo_name}"
  retention_in_days = 14
  tags              = local.tags
}

resource "aws_iam_role" "geo_build" {
  count = local.geo_refresh ? 1 : 0
  name  = local.geo_name
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "codebuild.amazonaws.com" }
    }]
  })
  tags = local.tags
}

resource "aws_iam_role_policy" "geo_build" {
  count = local.geo_refresh ? 1 : 0
  name  = "publish-private-inventory"
  role  = aws_iam_role.geo_build[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["dynamodb:Scan"]
        Resource = [aws_dynamodb_table.cars.arn, aws_dynamodb_table.asset_references[0].arn]
      },
      {
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = aws_secretsmanager_secret.asset_r2[0].arn
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.geo_build[0].arn}:*"
      }
    ]
  })
}

# Keep collection and approval builds serial within their own projects.
# A large ZIP/OCR refresh must not block an approval or withdrawal.
moved {
  from = aws_codebuild_project.geo_refresh[0]
  to   = aws_codebuild_project.geo_refresh["collection"]
}

resource "aws_codebuild_project" "geo_refresh" {
  for_each               = local.geo_refresh ? { collection = local.geo_name, approval = "${local.geo_name}-approval" } : {}
  name                   = each.value
  service_role           = aws_iam_role.geo_build[0].arn
  build_timeout          = 100
  concurrent_build_limit = 1

  artifacts {
    type = "NO_ARTIFACTS"
  }

  source {
    type      = "NO_SOURCE"
    buildspec = file("${path.module}/geo-refresh/buildspec.yml")
  }

  environment {
    compute_type = "BUILD_GENERAL1_MEDIUM"
    image        = "aws/codebuild/standard:7.0"
    type         = "LINUX_CONTAINER"
  }

  logs_config {
    cloudwatch_logs {
      group_name = aws_cloudwatch_log_group.geo_build[0].name
    }
  }

  depends_on = [aws_iam_role_policy.geo_build]
  tags       = local.tags
}

data "archive_file" "geo_refresh_trigger" {
  count       = local.geo_refresh ? 1 : 0
  type        = "zip"
  source_file = "${path.module}/geo-refresh/trigger.py"
  output_path = "${path.module}/.terraform/geo-refresh-trigger.zip"
}

resource "aws_iam_role" "geo_trigger" {
  count = local.geo_refresh ? 1 : 0
  name  = "${local.geo_name}-trigger"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "lambda.amazonaws.com" }
    }]
  })
  tags = local.tags
}

resource "aws_cloudwatch_log_group" "geo_trigger" {
  count             = local.geo_refresh ? 1 : 0
  name              = "/aws/lambda/${local.geo_name}"
  retention_in_days = 14
  tags              = local.tags
}

resource "aws_iam_role_policy" "geo_trigger" {
  count = local.geo_refresh ? 1 : 0
  name  = "trigger-private-inventory"
  role  = aws_iam_role.geo_trigger[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:UpdateItem"]
        Resource = aws_dynamodb_table.asset_references[0].arn
        Condition = {
          "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["geo-preview:collection"] }
          Null                        = { "dynamodb:LeadingKeys" = "false" }
        }
      },
      {
        Effect   = "Allow"
        Action   = ["codebuild:StartBuild", "codebuild:ListBuildsForProject", "codebuild:BatchGetBuilds"]
        Resource = [for project in aws_codebuild_project.geo_refresh : project.arn]
      },
      {
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = aws_secretsmanager_secret.asset_r2[0].arn
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.geo_trigger[0].arn}:*"
      }
    ]
  })
}

resource "aws_lambda_function" "geo_trigger" {
  count                          = local.geo_refresh ? 1 : 0
  function_name                  = local.geo_name
  role                           = aws_iam_role.geo_trigger[0].arn
  handler                        = "trigger.handler"
  runtime                        = "python3.12"
  filename                       = data.archive_file.geo_refresh_trigger[0].output_path
  source_code_hash               = data.archive_file.geo_refresh_trigger[0].output_base64sha256
  timeout                        = 15
  reserved_concurrent_executions = 1

  environment {
    variables = {
      REFERENCE_TABLE      = aws_dynamodb_table.asset_references[0].name
      BUILD_PROJECT        = aws_codebuild_project.geo_refresh["collection"].name
      APPROVAL_PROJECT     = aws_codebuild_project.geo_refresh["approval"].name
      R2_SECRET            = aws_secretsmanager_secret.asset_r2[0].arn
      APPROVAL_AUTH_SHA256 = var.geo_approval_authorization_sha256
    }
  }

  depends_on = [aws_iam_role_policy.geo_trigger]
  tags       = local.tags
}

resource "aws_cloudwatch_event_rule" "geo_collection" {
  count = local.geo_refresh ? 1 : 0
  name  = "${local.geo_name}-collection"
  event_pattern = jsonencode({
    source        = ["aws.batch"]
    "detail-type" = ["Batch Job State Change"]
    detail = {
      status   = ["SUCCEEDED", "FAILED"]
      jobQueue = [aws_batch_job_queue.main.arn, aws_batch_job_queue.detail.arn]
      "$or" = [
        {
          jobName = ["collect-draft", { prefix = "collect-detail-" }]
        },
        {
          jobDefinition = [for definition in [
            aws_batch_job_definition.asset_sync[0],
            aws_batch_job_definition.asset_shard[0],
            aws_batch_job_definition.asset_incremental[0],
            aws_batch_job_definition.asset_report_incremental[0],
          ] : { prefix = "${definition.arn_prefix}:" }]
        },
      ]
    }
  })
  tags = local.tags
}

resource "aws_cloudwatch_event_rule" "geo_reconcile" {
  count               = local.geo_refresh ? 1 : 0
  name                = "${local.geo_name}-reconcile"
  schedule_expression = "rate(5 minutes)"
  tags                = local.tags
}

resource "aws_cloudwatch_event_rule" "geo_approvals" {
  count = local.geo_refresh ? 1 : 0
  name  = "${local.geo_name}-approvals"
  event_pattern = jsonencode({
    source        = ["aws.codebuild"]
    "detail-type" = ["CodeBuild Build State Change"]
    detail = {
      "project-name" = [aws_codebuild_project.geo_refresh["approval"].name]
      "build-status" = ["SUCCEEDED", "FAILED", "FAULT", "STOPPED", "TIMED_OUT"]
    }
  })
  tags = local.tags
}

resource "aws_cloudwatch_event_target" "geo_approvals" {
  count = local.geo_refresh ? 1 : 0
  rule  = aws_cloudwatch_event_rule.geo_approvals[0].name
  arn   = aws_lambda_function.geo_trigger[0].arn
}

resource "aws_lambda_permission" "geo_approvals" {
  count         = local.geo_refresh ? 1 : 0
  statement_id  = "ReconcileApprovals"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.geo_trigger[0].function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.geo_approvals[0].arn
}

resource "aws_cloudwatch_event_target" "geo_collection" {
  count = local.geo_refresh ? 1 : 0
  rule  = aws_cloudwatch_event_rule.geo_collection[0].name
  arn   = aws_lambda_function.geo_trigger[0].arn
}

resource "aws_cloudwatch_event_target" "geo_reconcile" {
  count = local.geo_refresh ? 1 : 0
  rule  = aws_cloudwatch_event_rule.geo_reconcile[0].name
  arn   = aws_lambda_function.geo_trigger[0].arn
}

resource "aws_lambda_permission" "geo_collection" {
  count         = local.geo_refresh ? 1 : 0
  statement_id  = "CollectionJobs"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.geo_trigger[0].function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.geo_collection[0].arn
}

resource "aws_lambda_permission" "geo_reconcile" {
  count         = local.geo_refresh ? 1 : 0
  statement_id  = "ReconcileCollection"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.geo_trigger[0].function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.geo_reconcile[0].arn
}
