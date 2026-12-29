# Enable only after uploading a versioned Python 3.13/arm64 ZIP from bcar-agent.
variable "admin_agent_package" {
  type = object({
    bucket     = string
    key        = string
    version_id = string
  })
  default = null
}

variable "staff_agent_package" {
  type = object({
    bucket     = string
    key        = string
    version_id = string
  })
  default = null
}

locals {
  # SecureString values live outside Terraform and are never loaded into state.
  agent_trace_parameters = {
    for portal in keys(local.agents) : portal => "/${var.project_name}/${var.environment}/langfuse/${portal}"
    if var.environment == "prod"
  }
  agents = { for portal, config in {
    admin = {
      package       = var.admin_agent_package
      path          = "agent/mcp"
      handler       = "lambda_handler"
      role_variable = "AGENT_ROLE_ID"
    }
    staff = {
      package       = var.staff_agent_package
      path          = "staff-agent/mcp"
      handler       = "staff_handler"
      role_variable = "STAFF_AGENT_ROLE_ID"
    }
  } : portal => merge(config, { name = "${local.name_prefix}-${portal}-agent" }) if local.ops && config.package != null }
}

data "aws_caller_identity" "agent_tracing" {
  count = length(local.agent_trace_parameters) > 0 ? 1 : 0
}

resource "aws_iam_role_policy" "agent_tracing" {
  for_each = local.agent_trace_parameters
  name     = "read-langfuse-project"
  role     = aws_iam_role.agent[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "ssm:GetParameter"
      Resource = "arn:aws:ssm:${var.region}:${data.aws_caller_identity.agent_tracing[0].account_id}:parameter${each.value}"
    }]
  })
}

resource "aws_cloudwatch_log_group" "agent" {
  for_each          = local.agents
  name              = "/aws/lambda/${each.value.name}"
  retention_in_days = 14
  tags              = local.tags
}

resource "aws_iam_role" "agent" {
  for_each = local.agents
  name     = each.value.name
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
  for_each = local.agents
  name     = "read-ops"
  role     = aws_iam_role.agent[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.agent[each.key].arn}:*"
      },
      {
        Effect   = "Allow"
        Action   = "execute-api:Invoke"
        Resource = "${aws_apigatewayv2_api.ops[0].execution_arn}/$default/POST/${each.value.path}"
      }
    ]
  })
}

resource "aws_lambda_function" "agent" {
  for_each          = local.agents
  function_name     = each.value.name
  role              = aws_iam_role.agent[each.key].arn
  runtime           = "python3.13"
  architectures     = ["arm64"]
  handler           = "bcar_agent.entrypoints.${each.value.handler}.handler"
  s3_bucket         = each.value.package.bucket
  s3_key            = each.value.package.key
  s3_object_version = each.value.package.version_id
  timeout           = 35
  memory_size       = 1024
  environment {
    variables = merge(
      { OPS_API_ID = aws_apigatewayv2_api.ops[0].id },
      contains(keys(local.agent_trace_parameters), each.key) ? {
        LANGFUSE_PARAMETER = local.agent_trace_parameters[each.key]
      } : {}
    )
  }
  depends_on = [aws_iam_role_policy.agent, aws_iam_role_policy.agent_tracing]
  tags       = local.tags
}

# The invocation key is issued separately and kept in Pages secrets, never in state.
resource "aws_iam_user" "agent_pages" {
  for_each = local.agents
  name     = "${each.value.name}-pages"
  tags     = local.tags
}

resource "aws_iam_user_policy" "agent_pages" {
  for_each = local.agents
  name     = "invoke-agent"
  user     = aws_iam_user.agent_pages[each.key].name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "lambda:InvokeFunction"
      Resource = aws_lambda_function.agent[each.key].arn
    }]
  })
}

resource "aws_apigatewayv2_route" "agent_read" {
  for_each           = local.agents
  api_id             = aws_apigatewayv2_api.ops[0].id
  route_key          = "POST /${each.value.path}"
  target             = "integrations/${aws_apigatewayv2_integration.ops[0].id}"
  authorization_type = "AWS_IAM"
}

resource "aws_lambda_permission" "agent_read" {
  for_each      = local.agents
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.ops[0].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.ops[0].execution_arn}/$default/POST/${each.value.path}"
}

output "admin_agent" {
  value = contains(keys(local.agents), "admin") ? {
    function_name = aws_lambda_function.agent["admin"].function_name
    region        = var.region
    pages_user    = aws_iam_user.agent_pages["admin"].name
  } : null
}

output "staff_agent" {
  value = contains(keys(local.agents), "staff") ? {
    function_name = aws_lambda_function.agent["staff"].function_name
    region        = var.region
    pages_user    = aws_iam_user.agent_pages["staff"].name
  } : null
}

# Keep the deployed administrator resources at their existing identities.
moved {
  from = aws_cloudwatch_log_group.agent[0]
  to   = aws_cloudwatch_log_group.agent["admin"]
}

moved {
  from = aws_iam_role.agent[0]
  to   = aws_iam_role.agent["admin"]
}

moved {
  from = aws_iam_role_policy.agent[0]
  to   = aws_iam_role_policy.agent["admin"]
}

moved {
  from = aws_lambda_function.agent[0]
  to   = aws_lambda_function.agent["admin"]
}

moved {
  from = aws_iam_user.agent_pages[0]
  to   = aws_iam_user.agent_pages["admin"]
}

moved {
  from = aws_iam_user_policy.agent_pages[0]
  to   = aws_iam_user_policy.agent_pages["admin"]
}

moved {
  from = aws_apigatewayv2_route.agent_read[0]
  to   = aws_apigatewayv2_route.agent_read["admin"]
}

moved {
  from = aws_lambda_permission.agent_read[0]
  to   = aws_lambda_permission.agent_read["admin"]
}
