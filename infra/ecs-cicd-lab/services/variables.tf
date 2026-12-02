variable "aws_region" {
  description = "AWS region of the lab and its ECR repository."
  type        = string
  default     = "us-east-1"
  nullable    = false
}

variable "aws_account_id" {
  description = "AWS account authorized to host the lab and its ECR repository."
  type        = string
  default     = "837284256699"
  nullable    = false

  validation {
    condition     = can(regex("^[0-9]{12}$", var.aws_account_id))
    error_message = "Provide a 12-digit AWS account ID."
  }
}

variable "image_digest" {
  description = "Published ECR image digest to run in the lab."
  type        = string
  nullable    = false

  validation {
    condition     = can(regex("^sha256:[0-9a-f]{64}$", var.image_digest))
    error_message = "Provide an ECR image digest in sha256 format."
  }
}

variable "release_tag" {
  description = "ECR image tag for the release to identify in app responses."
  type        = string
  nullable    = false

  validation {
    condition     = can(regex("^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$", var.release_tag))
    error_message = "Provide a valid Docker image tag."
  }
}
