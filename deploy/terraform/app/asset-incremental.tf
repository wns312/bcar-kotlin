resource "aws_cloudwatch_query_definition" "asset_collection_by_source" {
  count           = local.asset_incremental ? 1 : 0
  name            = "${local.name_prefix}/Asset collection by source"
  log_group_names = [aws_cloudwatch_log_group.batch.name]
  query_string    = <<-QUERY
    filter @message like /ASSET_COLLECTION source=/
    | parse @message /ASSET_COLLECTION source=(?<source>\S+) kind=(?<kind>\S+) stage=(?<stage>\S+) outcome=(?<outcome>\S+) http=(?<httpStatus>\d+) archived=(?<archived>\d+) reused=(?<reused>\d+) originalOnly=(?<originalOnly>\d+) invalidPhotos=(?<invalidPhotos>\d+)/
    | stats count(*) as requests, sum(archived) as stored, sum(reused) as reused, sum(originalOnly) as originalOnly, sum(invalidPhotos) as invalidPhotos by source, kind, stage, outcome, httpStatus
    | sort source asc
  QUERY
}

locals {
  asset_incremental = local.prod_asset_sync && var.asset_incremental_enabled
  asset_collection_queue_partitions = {
    "ForAllValues:StringEquals" = { "dynamodb:LeadingKeys" = ["asset-photo-queue:thebestcar", "asset-report-queue:thebestcar"] }
    Null                        = { "dynamodb:LeadingKeys" = "false" }
  }
}

resource "aws_iam_role_policy" "detail_asset_photo_queue" {
  count = local.asset_incremental ? 1 : 0
  name  = "${local.name_prefix}-detail-asset-photo-queue"
  role  = aws_iam_role.batch_job.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Action    = ["dynamodb:PutItem"]
        Resource  = aws_dynamodb_table.asset_references[0].arn
        Condition = local.asset_collection_queue_partitions
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:UpdateItem"]
        Resource = aws_dynamodb_table.asset_references[0].arn
        Condition = {
          "ForAllValues:StringEquals" = {
            "dynamodb:LeadingKeys" = concat(
              ["asset-request-gate:thebestcar"],
              [for site in ["gyeonggicar", "no1-kcar", "jym", "pocari", "insaeng", "gojunyong", "eutteum", "hangisa"] : "asset-request-gate:carmodoo:${site}"]
            )
          }
          Null = { "dynamodb:LeadingKeys" = "false" }
        }
      }
    ]
  })
}

resource "aws_iam_role_policy" "collect_asset_photo_queue" {
  count = local.asset_incremental ? 1 : 0
  name  = "${local.name_prefix}-collect-asset-photo-queue"
  role  = aws_iam_role.asset_sync[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = ["dynamodb:Query", "dynamodb:UpdateItem", "dynamodb:DeleteItem"]
      Resource  = aws_dynamodb_table.asset_references[0].arn
      Condition = local.asset_collection_queue_partitions
    }]
  })
}

resource "aws_batch_job_definition" "asset_incremental" {
  count                 = local.asset_incremental ? 1 : 0
  name                  = "${local.name_prefix}-asset-incremental-job"
  type                  = "container"
  platform_capabilities = ["FARGATE"]
  container_properties = jsonencode(merge(local.container_properties, {
    jobRoleArn = aws_iam_role.asset_sync[0].arn
    command = [
      "--job=asset-sync", "--next=false", "--asset-incremental=true",
      "--bcar.asset.vehicle-source.base-uri=https://thebestcar.kr/car/carView.html",
      "--bcar.asset.vehicle-source.allowed-image-hosts[0]=image.carmodoo.com"
    ]
    environment = [{
      name  = "SPRING_PROFILES_ACTIVE"
      value = "prod,asset-sync-prod"
    }]
  }))

  retry_strategy {
    attempts = 1
  }

  timeout {
    attempt_duration_seconds = 900
  }

  tags = local.tags
}

resource "aws_batch_job_definition" "asset_report_incremental" {
  count                 = local.asset_incremental ? 1 : 0
  name                  = "${local.name_prefix}-asset-report-incremental-job"
  type                  = "container"
  platform_capabilities = ["FARGATE"]
  container_properties = jsonencode(merge(local.container_properties, {
    jobRoleArn = aws_iam_role.asset_sync[0].arn
    command    = ["--job=asset-sync", "--next=false", "--asset-incremental=true", "--asset-inspection-report=true"]
    environment = [{
      name  = "SPRING_PROFILES_ACTIVE"
      value = "prod,asset-sync-prod"
    }]
  }))

  retry_strategy {
    attempts = 1
  }

  timeout {
    attempt_duration_seconds = 900
  }

  tags = local.tags
}

resource "aws_scheduler_schedule" "asset_report_incremental" {
  count               = local.asset_incremental ? 1 : 0
  name                = "${local.name_prefix}-asset-report-incremental"
  schedule_expression = "rate(15 minutes)"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = "arn:aws:scheduler:::aws-sdk:batch:submitJob"
    role_arn = aws_iam_role.scheduler[0].arn
    input = jsonencode({
      JobName       = "asset-report-incremental"
      JobQueue      = aws_batch_job_queue.main.arn
      JobDefinition = aws_batch_job_definition.asset_report_incremental[0].name
    })

    retry_policy {
      maximum_event_age_in_seconds = 600
      maximum_retry_attempts       = 2
    }
  }

  depends_on = [aws_iam_role_policy.scheduler_submit, aws_iam_role_policy.collect_asset_photo_queue]
}

resource "aws_scheduler_schedule" "asset_incremental" {
  count               = local.asset_incremental ? 1 : 0
  name                = "${local.name_prefix}-asset-incremental"
  schedule_expression = "rate(15 minutes)"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = "arn:aws:scheduler:::aws-sdk:batch:submitJob"
    role_arn = aws_iam_role.scheduler[0].arn
    input = jsonencode({
      JobName       = "asset-incremental"
      JobQueue      = aws_batch_job_queue.main.arn
      JobDefinition = aws_batch_job_definition.asset_incremental[0].name
    })

    retry_policy {
      maximum_event_age_in_seconds = 600
      maximum_retry_attempts       = 2
    }
  }

  depends_on = [aws_iam_role_policy.scheduler_submit, aws_iam_role_policy.collect_asset_photo_queue]
}
