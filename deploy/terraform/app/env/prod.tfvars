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
  key        = "artifacts/bcar-agent/c264943c89e957fa3fef5bf677375b8b15be3307682f7a71b157aa9aec8ca2cf.zip"
  version_id = "r9_TpbDIELDFNd2hyibXaID7SApcS.Lr"
}

# wns312/bcar-agent e3e485d, separate staff graph, handler and Langfuse project
staff_agent_package = {
  bucket     = "bcar-terraform-state"
  key        = "artifacts/bcar-staff-agent/77ed7360a4fedeefdd856a0fde0f8e5b7b50ac2b9e526d939d00f867d590f12a.zip"
  version_id = "xcCfdKWM5snYGX8jiwSx5pXglb1iOo83"
}
