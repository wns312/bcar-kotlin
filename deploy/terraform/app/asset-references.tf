resource "aws_dynamodb_table" "asset_references" {
  count                       = var.asset_reference_table_enabled ? 1 : 0
  name                        = "${local.name_prefix}-asset-references"
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "listingId"
  range_key                   = "referenceId"
  deletion_protection_enabled = true

  attribute {
    name = "listingId"
    type = "S"
  }

  attribute {
    name = "referenceId"
    type = "S"
  }

  point_in_time_recovery {
    enabled = true
  }

  tags = local.tags
}
