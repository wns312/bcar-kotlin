# Enable only after uploading a versioned Python 3.13/arm64 ZIP from bcar-agent.
variable "admin_agent_package" {
  type = object({
    bucket     = string
    key        = string
    version_id = string
  })
  default = null
}

locals {
  agent      = local.ops && var.admin_agent_package != null
  agent_name = "${local.name_prefix}-admin-agent"
}

resource "aws_cloudwatch_log_group" "agent" {
  count             = local.agent ? 1 : 0
  name              = "/aws/lambda/${local.agent_name}"
  retention_in_days = 14
  tags              = local.tags
}

resource "aws_iam_role" "agent" {
  count = local.agent ? 1 : 0
  name  = local.agent_name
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

resource "aws_iam_role_policy" "agent" {
  count = local.agent ? 1 : 0
  name  = "read-ops"
  role  = aws_iam_role.agent[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.agent[0].arn}:*"
      },
      {
        Effect   = "Allow"
        Action   = "execute-api:Invoke"
        Resource = "${aws_apigatewayv2_api.ops[0].execution_arn}/$default/POST/agent/mcp"
      }
    ]
  })
}

resource "aws_lambda_function" "agent" {
  count             = local.agent ? 1 : 0
  function_name     = local.agent_name
  role              = aws_iam_role.agent[0].arn
  runtime           = "python3.13"
  architectures     = ["arm64"]
  handler           = "bcar_agent.entrypoints.lambda_handler.handler"
  s3_bucket         = var.admin_agent_package.bucket
  s3_key            = var.admin_agent_package.key
  s3_object_version = var.admin_agent_package.version_id
  timeout           = 35
  memory_size       = 1024
  environment {
    variables = { OPS_API_ID = aws_apigatewayv2_api.ops[0].id }
  }
  depends_on = [aws_iam_role_policy.agent]
  tags       = local.tags
}

# The invocation key is issued separately and kept in Pages secrets, never in state.
resource "aws_iam_user" "agent_pages" {
  count = local.agent ? 1 : 0
  name  = "${local.agent_name}-pages"
  tags  = local.tags
}

resource "aws_iam_user_policy" "agent_pages" {
  count = local.agent ? 1 : 0
  name  = "invoke-agent"
  user  = aws_iam_user.agent_pages[0].name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "lambda:InvokeFunction"
      Resource = aws_lambda_function.agent[0].arn
    }]
  })
}

resource "aws_apigatewayv2_route" "agent_read" {
  count              = local.agent ? 1 : 0
  api_id             = aws_apigatewayv2_api.ops[0].id
  route_key          = "POST /agent/mcp"
  target             = "integrations/${aws_apigatewayv2_integration.ops[0].id}"
  authorization_type = "AWS_IAM"
}

resource "aws_lambda_permission" "agent_read" {
  count         = local.agent ? 1 : 0
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.ops[0].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.ops[0].execution_arn}/$default/POST/agent/mcp"
}

output "admin_agent" {
  value = local.agent ? {
    function_name = aws_lambda_function.agent[0].function_name
    region        = var.region
    pages_user    = aws_iam_user.agent_pages[0].name
  } : null
}
