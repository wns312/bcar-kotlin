# Independent of GEO publication. Only production has both GEO projects.
variable "ops_mcp_enabled" {
  type    = bool
  default = false
}

variable "ops_mcp_callbacks" {
  type        = list(string)
  default     = []
  description = "Exact additional callback-ID URLs printed by ChatGPT or Codex"
  validation {
    condition = alltrue([for url in var.ops_mcp_callbacks :
      can(regex("^(https://chatgpt[.]com/connector/oauth/|http://127[.]0[.]0[.]1/callback/)[a-zA-Z0-9_-]+$", url))
    ])
    error_message = "Only exact ChatGPT or Codex loopback callback IDs are allowed."
  }
}

locals {
  ops      = var.ops_mcp_enabled && local.geo_refresh
  ops_name = "${local.name_prefix}-ops-mcp"
  ops_routes = local.ops ? toset([
    "GET /.well-known/oauth-protected-resource", "GET /.well-known/oauth-protected-resource/mcp", "GET /mcp", "POST /mcp"
  ]) : toset([])
  ops_resource = local.ops ? "${aws_apigatewayv2_api.ops[0].api_endpoint}/mcp" : null
  ops_issuer   = local.ops ? "https://${aws_cognito_user_pool.ops[0].endpoint}" : null
}

resource "aws_cognito_user_pool" "ops" {
  count          = local.ops ? 1 : 0
  name           = local.ops_name
  user_pool_tier = "LITE"
  tags           = local.tags
  admin_create_user_config {
    allow_admin_create_user_only = true
  }
  password_policy {
    minimum_length                   = 14
    require_lowercase                = true
    require_uppercase                = true
    require_numbers                  = true
    require_symbols                  = true
    temporary_password_validity_days = 3
  }
  mfa_configuration = "ON"
  software_token_mfa_configuration {
    enabled = true
  }
  account_recovery_setting {
    recovery_mechanism {
      name     = "verified_email"
      priority = 1
    }
  }
}

resource "aws_cognito_user_pool_domain" "ops" {
  count        = local.ops ? 1 : 0
  user_pool_id = aws_cognito_user_pool.ops[0].id
  domain       = "${local.ops_name}-${lower(split("_", aws_cognito_user_pool.ops[0].id)[1])}"
}

resource "aws_cognito_user_group" "operators" {
  count        = local.ops ? 1 : 0
  user_pool_id = aws_cognito_user_pool.ops[0].id
  name         = "operators"
}

resource "aws_cognito_user_group" "option_readers" {
  count        = local.ops ? 1 : 0
  user_pool_id = aws_cognito_user_pool.ops[0].id
  name         = "option-readers"
}

resource "aws_cognito_resource_server" "ops" {
  count        = local.ops ? 1 : 0
  user_pool_id = aws_cognito_user_pool.ops[0].id
  identifier   = "bcar"
  name         = local.ops_name
  scope {
    scope_name        = "ops"
    scope_description = "BCAR operational tools subject to operator permissions"
  }
}

resource "aws_cognito_user_pool_client" "ops" {
  count                                = local.ops ? 1 : 0
  name                                 = local.ops_name
  user_pool_id                         = aws_cognito_user_pool.ops[0].id
  generate_secret                      = false
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["${aws_cognito_resource_server.ops[0].identifier}/ops", "openid", "email"]
  supported_identity_providers         = ["COGNITO"]
  explicit_auth_flows                  = ["ALLOW_REFRESH_TOKEN_AUTH"]
  enable_token_revocation              = true
  prevent_user_existence_errors        = "ENABLED"
  access_token_validity                = 15
  id_token_validity                    = 15
  refresh_token_validity               = 30
  token_validity_units {
    access_token  = "minutes"
    id_token      = "minutes"
    refresh_token = "days"
  }
  callback_urls = concat([
    "http://127.0.0.1/callback",
    "https://chatgpt.com/connector_platform_oauth_redirect"
  ], var.ops_mcp_callbacks)
}

resource "aws_dynamodb_table" "ops_requests" {
  count        = local.ops ? 1 : 0
  name         = "${local.ops_name}-requests"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "id"
  attribute {
    name = "id"
    type = "S"
  }
  ttl {
    attribute_name = "expires"
    enabled        = true
  }
  tags = local.tags
}

resource "aws_cloudwatch_log_group" "ops" {
  count             = local.ops ? 1 : 0
  name              = "/aws/lambda/${local.ops_name}"
  retention_in_days = 14
  tags              = local.tags
}

resource "aws_iam_role" "ops" {
  count = local.ops ? 1 : 0
  name  = local.ops_name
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

resource "aws_iam_role_policy" "ops" {
  count = local.ops ? 1 : 0
  name  = "ops-mcp"
  role  = aws_iam_role.ops[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.ops[0].arn}:*"
      },
      {
        Effect   = "Allow"
        Action   = ["logs:GetLogEvents"]
        Resource = "${aws_cloudwatch_log_group.batch.arn}:log-stream:*"
      },
      {
        Effect   = "Allow"
        Action   = ["logs:FilterLogEvents"]
        Resource = "${aws_cloudwatch_log_group.geo_build[0].arn}:*"
      },
      {
        Effect   = "Allow"
        Action   = ["batch:ListJobs", "batch:DescribeJobs"]
        Resource = "*"
      },
      {
        Effect = "Allow", Action = "cognito-idp:AdminListGroupsForUser", Resource = aws_cognito_user_pool.ops[0].arn
      },
      {
        Effect = "Allow", Action = "lambda:InvokeFunction", Resource = aws_lambda_function.ops_cost[0].arn
      },
      {
        Effect   = "Allow", Action = "lambda:GetFunctionConfiguration"
        Resource = concat([aws_lambda_function.ops_cost[0].arn], [for config in local.agents : "arn:aws:lambda:${var.region}:${data.aws_caller_identity.asset_backfill[0].account_id}:function:${config.name}"])
      },
      {
        Effect   = "Allow", Action = "dynamodb:DescribeTable"
        Resource = [aws_dynamodb_table.cars.arn, aws_dynamodb_table.asset_references[0].arn]
      },
      {
        Effect   = "Allow"
        Action   = "dynamodb:GetItem"
        Resource = aws_dynamodb_table.cars.arn
        Condition = {
          "ForAllValues:StringEquals" = { "dynamodb:Attributes" = ["carNumber", "isActive", "detail"] }
          Null                        = { "dynamodb:Attributes" = "false" }
        }
      },
      {
        Effect = "Allow", Action = "cloudwatch:GetMetricData", Resource = "*"
      },
      {
        Effect   = "Allow", Action = "batch:CancelJob"
        Resource = "arn:aws:batch:${var.region}:${data.aws_caller_identity.asset_backfill[0].account_id}:job/*"
      },
      {
        Effect   = "Allow"
        Action   = ["batch:SubmitJob"]
        Resource = [aws_batch_job_queue.main.arn, aws_batch_job_definition.main.arn]
      },
      {
        Effect   = "Allow"
        Action   = ["codebuild:ListBuildsForProject", "codebuild:BatchGetBuilds"]
        Resource = [for project in aws_codebuild_project.geo_refresh : project.arn]
      },
      {
        Effect   = "Allow"
        Action   = ["dynamodb:GetItem", "dynamodb:PutItem", "dynamodb:UpdateItem"]
        Resource = aws_dynamodb_table.ops_requests[0].arn
        Condition = {
          "ForAllValues:StringLike" = { "dynamodb:LeadingKeys" = ["request#*", "draft-lock", "retry#*"] }
          Null                      = { "dynamodb:LeadingKeys" = "false" }
        }
      }
    ]
  })
}

data "archive_file" "ops" {
  count       = local.ops ? 1 : 0
  type        = "zip"
  output_path = "${path.module}/.terraform/ops-mcp.zip"
  dynamic "source" {
    for_each = toset(["server.py", "operations.py", "health.py", "option_trace.py"])
    content {
      filename = source.value
      content  = file("${path.module}/ops-mcp/${source.value}")
    }
  }
}

resource "aws_lambda_function" "ops" {
  count            = local.ops ? 1 : 0
  function_name    = local.ops_name
  role             = aws_iam_role.ops[0].arn
  runtime          = "python3.12"
  handler          = "server.handler"
  filename         = data.archive_file.ops[0].output_path
  source_code_hash = data.archive_file.ops[0].output_base64sha256
  timeout          = 25
  memory_size      = 256
  environment {
    variables = merge({
      for portal, config in local.agents : config.role_variable => aws_iam_role.agent[portal].unique_id
      }, {
      RESOURCE          = local.ops_resource
      ISSUER            = local.ops_issuer
      CLIENT_ID         = aws_cognito_user_pool_client.ops[0].id
      MAIN              = aws_batch_job_queue.main.arn
      DETAIL            = aws_batch_job_queue.detail.arn
      UPLOAD            = aws_batch_job_queue.sync_and_upload.arn
      DEFINITION_PREFIX = trimsuffix(aws_batch_job_definition.main.arn_prefix, "job")
      DRAFT_DEFINITION  = aws_batch_job_definition.main.arn
      LOG_GROUP         = aws_cloudwatch_log_group.batch.name
      GEO_LOG_GROUP     = aws_cloudwatch_log_group.geo_build[0].name
      GEO_COLLECTION    = aws_codebuild_project.geo_refresh["collection"].name
      GEO_APPROVAL      = aws_codebuild_project.geo_refresh["approval"].name
      OPS_POOL          = aws_cognito_user_pool.ops[0].id
      COST_FUNCTION     = aws_lambda_function.ops_cost[0].function_name
      AGENT_FUNCTIONS   = jsonencode({ for name, config in local.agents : name => config.name })
      CARS_TABLE        = aws_dynamodb_table.cars.name
      ASSETS_TABLE      = aws_dynamodb_table.asset_references[0].name
      LOCK_TABLE        = aws_dynamodb_table.ops_requests[0].name
      SCHEDULE_HOURS    = split(" ", var.pipeline_schedule)[1]
    })
  }
  lifecycle {
    precondition {
      condition     = can(regex("^cron[(]0 [0-9,]+ [?] [*] 2-7 [*][)]$", var.pipeline_schedule))
      error_message = "Update the MCP guard before changing the pipeline schedule."
    }
  }
  depends_on = [aws_iam_role_policy.ops]
  tags       = local.tags
}

resource "aws_apigatewayv2_api" "ops" {
  count         = local.ops ? 1 : 0
  name          = local.ops_name
  protocol_type = "HTTP"
  tags          = local.tags
}

resource "aws_apigatewayv2_authorizer" "ops" {
  count            = local.ops ? 1 : 0
  api_id           = aws_apigatewayv2_api.ops[0].id
  name             = local.ops_name
  authorizer_type  = "JWT"
  identity_sources = ["$request.header.Authorization"]
  jwt_configuration {
    audience = [local.ops_resource, aws_cognito_user_pool_client.ops[0].id]
    issuer   = local.ops_issuer
  }
}

resource "aws_apigatewayv2_integration" "ops" {
  count                  = local.ops ? 1 : 0
  api_id                 = aws_apigatewayv2_api.ops[0].id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.ops[0].invoke_arn
  payload_format_version = "2.0"
  timeout_milliseconds   = 27000
}

resource "aws_apigatewayv2_route" "ops" {
  for_each             = local.ops_routes
  api_id               = aws_apigatewayv2_api.ops[0].id
  route_key            = each.key
  target               = "integrations/${aws_apigatewayv2_integration.ops[0].id}"
  authorization_type   = each.key == "POST /mcp" ? "JWT" : "NONE"
  authorizer_id        = each.key == "POST /mcp" ? aws_apigatewayv2_authorizer.ops[0].id : null
  authorization_scopes = each.key == "POST /mcp" ? ["bcar/ops"] : null
}

resource "aws_apigatewayv2_stage" "ops" {
  count       = local.ops ? 1 : 0
  api_id      = aws_apigatewayv2_api.ops[0].id
  name        = "$default"
  auto_deploy = true
  default_route_settings {
    throttling_burst_limit = 15
    throttling_rate_limit  = 5
  }
  tags = local.tags
}

resource "aws_lambda_permission" "ops" {
  for_each      = local.ops_routes
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.ops[0].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.ops[0].execution_arn}/$default/${replace(each.key, " /", "/")}"
}

output "ops_mcp" {
  value = local.ops ? {
    url       = local.ops_resource
    client_id = aws_cognito_user_pool_client.ops[0].id
    issuer    = local.ops_issuer
  } : null
}
