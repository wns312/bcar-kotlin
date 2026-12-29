environment                         = "prod"
project_name                        = "bcar"
batch_detail_max_vcpus              = 16
asset_reference_table_enabled       = true
asset_incremental_enabled           = true
asset_upload_prefer_archive_enabled = true
pipeline_schedule                   = "cron(0 2,6,12,16,21,23 ? * 2-7 *)"
geo_auto_publish_enabled            = true
geo_approval_authorization_sha256   = "92adb76d4d52430c77e49e9b9253259a5e39744b3361d5b12058505b1f34f0c9"
ops_mcp_enabled                     = true
ops_mcp_callbacks = [
  "http://127.0.0.1/callback/aZKnjj9MYDpg",
  "https://chatgpt.com/connector/oauth/lM2e_TLqm-KF",
]

# wns312/bcar-agent e3e485d, Python 3.13 arm64, admin Langfuse project
admin_agent_package = {
  bucket     = "bcar-terraform-state"
  key        = "artifacts/bcar-agent/4937e72bd3d009c0c9d8260102ffdd6067bbd794a3c29d94935bcebe561f853c.zip"
  version_id = "nxmXt9N0OCLq7NRzVKCfNJ6h45lsRyfA"
}

# wns312/bcar-agent e3e485d, separate staff graph, handler and Langfuse project
staff_agent_package = {
  bucket     = "bcar-terraform-state"
  key        = "artifacts/bcar-staff-agent/96b5a8e1344b7bb3fc93cfa66416fca41fbae8b200b732466c79509a15828822.zip"
  version_id = "O7TfzKm4hyJqQRyiXdfCIizb05l6Sepq"
}
