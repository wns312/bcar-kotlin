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

# wns312/bcar-agent b794e29, Python 3.13 arm64
admin_agent_package = {
  bucket     = "bcar-terraform-state"
  key        = "artifacts/bcar-agent/a181bdbc07d55702b1bd72203aca11237ccd234dbe2789b08ef53dfb0d9123e8.zip"
  version_id = "s6gSsR0rr2KlYaNDA0JTEAQWdVKmvq9g"
}
