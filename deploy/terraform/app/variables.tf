variable "project_name" {
  type        = string
  description = "Project name used for naming resources."
  default     = "bcar"
}

variable "environment" {
  type        = string
  description = "Environment name (e.g., dev, prod)."
}

variable "region" {
  type        = string
  description = "AWS region for app resources."
  default     = "ap-northeast-2"
}

variable "vpc_cidr" {
  type        = string
  description = "CIDR block for the VPC."
  default     = "10.10.0.0/16"
}

variable "public_subnet_cidrs" {
  type        = list(string)
  description = "CIDR blocks for public subnets."
  default     = ["10.10.0.0/24", "10.10.1.0/24"]
}

variable "batch_max_vcpus" {
  type        = number
  description = "Maximum vCPUs for Batch compute environment."
  default     = 256
}

variable "batch_detail_max_vcpus" {
  type        = number
  description = "Maximum vCPUs for the detail-collection compute environment (= max concurrent detail child jobs)."
  default     = 2
}

variable "asset_reference_table_enabled" {
  type        = bool
  description = "Provision the separate table for private asset archive references."
  default     = false
}

variable "asset_vehicle_lookup_enabled" {
  type        = bool
  description = "Add the source listing lookup index and allow the asset job to query it."
  default     = false
}

variable "asset_incremental_enabled" {
  type        = bool
  description = "Queue vehicle photos as details are collected and run the production incremental collector."
  default     = false
}

variable "asset_upload_prefer_archive_enabled" {
  type        = bool
  description = "Prefer verified R2 photos in every production sync-upload job."
  default     = false
}

variable "pipeline_schedule" {
  type        = string
  description = "collect-draft 라운드를 여는 Scheduler cron(Asia/Seoul). null이면 스케줄을 만들지 않는다."
  default     = null
}

variable "geo_auto_publish_enabled" {
  description = "Refresh the private GEO inventory after production collection jobs"
  type        = bool
  default     = false
}

variable "geo_approval_authorization_sha256" {
  description = "SHA-256 of the approval notification Authorization header. The random token is stored only in the queue consumer."
  type        = string
  default     = ""
  validation {
    condition     = var.geo_approval_authorization_sha256 == "" || can(regex("^[0-9a-f]{64}$", var.geo_approval_authorization_sha256))
    error_message = "Use the SHA-256 digest of the authorization header."
  }
}
