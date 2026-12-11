environment                         = "prod"
project_name                        = "bcar"
batch_detail_max_vcpus              = 16
asset_reference_table_enabled       = true
asset_incremental_enabled           = true
asset_upload_prefer_archive_enabled = true
pipeline_schedule                   = "cron(0 2,6,12,16,21,23 ? * 2-7 *)"
geo_auto_publish_enabled            = true
