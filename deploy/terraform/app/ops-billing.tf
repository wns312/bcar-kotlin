# Only the billing function has Cost Explorer access. Scope is fixed at deployment.
variable "ops_cost_scope" {
  type        = string
  default     = "project"
  description = "Project cost allocation tag in this AWS account. Account totals require explicit opt-in."
  validation {
    condition     = contains(["project", "account"], var.ops_cost_scope)
    error_message = "Choose project or account."
  }
}

resource "aws_cognito_user_group" "billing" {
  count        = local.ops ? 1 : 0
  user_pool_id = aws_cognito_user_pool.ops[0].id
  name         = "billing"
}

resource "aws_iam_role" "ops_cost" {
  count = local.ops ? 1 : 0
  name  = "${local.ops_name}-billing"
  tags  = local.tags
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "lambda.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy" "ops_cost" {
  count = local.ops ? 1 : 0
  name  = "cost-summary"
  role  = aws_iam_role.ops_cost[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "ce:GetCostAndUsage", Resource = "*" },
      {
        Effect   = "Allow", Action = ["dynamodb:GetItem", "dynamodb:PutItem"]
        Resource = aws_dynamodb_table.ops_requests[0].arn
        Condition = {
          "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["cost#*"] }
          Null                      = { "dynamodb:LeadingKeys" = "false" }
        }
      }
    ]
  })
}

data "archive_file" "ops_cost" {
  count       = local.ops ? 1 : 0
  type        = "zip"
  source_file = "${path.module}/ops-mcp/billing.py"
  output_path = "${path.module}/.terraform/ops-cost.zip"
}

resource "aws_lambda_function" "ops_cost" {
  count            = local.ops ? 1 : 0
  function_name    = "${local.ops_name}-billing"
  role             = aws_iam_role.ops_cost[0].arn
  runtime          = "python3.12"
  handler          = "billing.handler"
  filename         = data.archive_file.ops_cost[0].output_path
  source_code_hash = data.archive_file.ops_cost[0].output_base64sha256
  memory_size      = 128
  timeout          = 18
  environment {
    variables = {
      CACHE_TABLE     = aws_dynamodb_table.ops_requests[0].name
      BILLING_ACCOUNT = data.aws_caller_identity.asset_backfill[0].account_id
      COST_PROJECT    = var.ops_cost_scope == "project" ? var.project_name : ""
    }
  }
  depends_on = [aws_iam_role_policy.ops_cost]
  tags       = local.tags
}
