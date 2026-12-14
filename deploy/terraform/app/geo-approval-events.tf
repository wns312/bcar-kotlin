# Only the queue consumer can request a recheck. It cannot supply a release,
# project name or build parameters. The trigger authenticates before reading R2.
resource "aws_apigatewayv2_api" "geo_approvals" {
  count         = local.geo_refresh ? 1 : 0
  name          = "${local.geo_name}-approvals"
  protocol_type = "HTTP"
  tags          = local.tags

  lifecycle {
    precondition {
      condition     = var.geo_approval_authorization_sha256 != ""
      error_message = "Configure the approval queue consumer before enabling approvals."
    }
  }
}

resource "aws_apigatewayv2_integration" "geo_approvals" {
  count                  = local.geo_refresh ? 1 : 0
  api_id                 = aws_apigatewayv2_api.geo_approvals[0].id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.geo_trigger[0].invoke_arn
  payload_format_version = "2.0"
  timeout_milliseconds   = 16000
}

resource "aws_apigatewayv2_route" "geo_approvals" {
  count     = local.geo_refresh ? 1 : 0
  api_id    = aws_apigatewayv2_api.geo_approvals[0].id
  route_key = "POST /approvals"
  target    = "integrations/${aws_apigatewayv2_integration.geo_approvals[0].id}"
}

resource "aws_apigatewayv2_stage" "geo_approvals" {
  count       = local.geo_refresh ? 1 : 0
  api_id      = aws_apigatewayv2_api.geo_approvals[0].id
  name        = "$default"
  auto_deploy = true
  tags        = local.tags

  default_route_settings {
    throttling_burst_limit = 3
    throttling_rate_limit  = 1
  }
}

resource "aws_lambda_permission" "geo_approval_notification" {
  count         = local.geo_refresh ? 1 : 0
  statement_id  = "ApprovalNotification"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.geo_trigger[0].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.geo_approvals[0].execution_arn}/$default/POST/approvals"
}

output "geo_approval_api_id" {
  description = "API ID for the Cloudflare approval queue consumer"
  value       = one(aws_apigatewayv2_api.geo_approvals[*].id)
}
