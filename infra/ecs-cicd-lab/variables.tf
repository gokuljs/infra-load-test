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

