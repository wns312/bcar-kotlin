data "aws_caller_identity" "asset_backfill" {
  count = local.prod_asset_sync ? 1 : 0
}

locals {
  asset_backfill_name = "${local.name_prefix}-asset-backfill"
}

resource "aws_iam_role" "asset_backfill" {
  count = local.prod_asset_sync ? 1 : 0
  name  = "${local.asset_backfill_name}-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "states.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = {
        StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.asset_backfill[0].account_id }
        ArnEquals = {
          "aws:SourceArn" = "arn:aws:states:${var.region}:${data.aws_caller_identity.asset_backfill[0].account_id}:stateMachine:${local.asset_backfill_name}"
        }
      }
    }]
  })

  tags = local.tags
}

resource "aws_iam_role_policy" "asset_backfill" {
  count = local.prod_asset_sync ? 1 : 0
  name  = local.asset_backfill_name
  role  = aws_iam_role.asset_backfill[0].id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = ["batch:SubmitJob", "batch:TagResource"]
        Resource = [
          aws_batch_job_queue.main.arn,
          aws_batch_job_definition.asset_sync[0].arn,
          "arn:aws:batch:${var.region}:${data.aws_caller_identity.asset_backfill[0].account_id}:job/*"
        ]
        Condition = {
          StringEquals = { "aws:RequestTag/AssetBackfillWorkflow" = local.asset_backfill_name }
        }
      },
      {
        Effect   = "Allow"
        Action   = ["batch:DescribeJobs"]
        Resource = "*"
      },
      {
        Effect   = "Allow"
        Action   = ["batch:TerminateJob"]
        Resource = "arn:aws:batch:${var.region}:${data.aws_caller_identity.asset_backfill[0].account_id}:job/*"
        Condition = {
          StringEquals = { "aws:ResourceTag/AssetBackfillWorkflow" = local.asset_backfill_name }
        }
      },
      {
        Effect   = "Allow"
        Action   = ["events:PutTargets", "events:PutRule", "events:DescribeRule"]
        Resource = "arn:aws:events:${var.region}:${data.aws_caller_identity.asset_backfill[0].account_id}:rule/StepFunctionsGetEventsForBatchJobsRule"
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem"]
        Resource = aws_dynamodb_table.asset_references[0].arn
        Condition = {
          "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["asset-backfill:*"] }
          Null                      = { "dynamodb:LeadingKeys" = "false" }
        }
      }
    ]
  })
}

resource "aws_sfn_state_machine" "asset_backfill" {
  count    = local.prod_asset_sync ? 1 : 0
  name     = local.asset_backfill_name
  role_arn = aws_iam_role.asset_backfill[0].arn
  type     = "STANDARD"

  definition = templatefile("${path.module}/asset-backfill.asl.json.tftpl", {
    workflow_name    = local.asset_backfill_name
    reference_table  = aws_dynamodb_table.asset_references[0].name
    batch_queue      = aws_batch_job_queue.main.arn
    batch_definition = aws_batch_job_definition.asset_sync[0].arn
  })

  depends_on = [aws_iam_role_policy.asset_backfill]

  tags = local.tags
}
