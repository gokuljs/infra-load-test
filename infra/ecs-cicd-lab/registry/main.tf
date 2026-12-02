terraform {
  required_version = ">= 1.10.0, < 2.0.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

variable "aws_region" {
  description = "AWS region for the Fargate lab."
  type        = string
  default     = "us-east-1"
  nullable    = false
}

variable "aws_account_id" {
  description = "AWS account authorized to host the Fargate lab."
  type        = string
  default     = "837284256699"
  nullable    = false

  validation {
    condition     = can(regex("^[0-9]{12}$", var.aws_account_id))
    error_message = "Provide a 12-digit AWS account ID."
  }
}

provider "aws" {
  region              = var.aws_region
  allowed_account_ids = [var.aws_account_id]

  default_tags {
    tags = {
      Project     = "1million-testing"
      Environment = "ecs-cicd-lab"
      ManagedBy   = "terraform"
    }
  }
}

resource "aws_ecr_repository" "app" {
  name                 = "1million-ecs-cicd-lab"
  image_tag_mutability = "IMMUTABLE"
  force_delete         = true

  encryption_configuration {
    encryption_type = "AES256"
  }

  image_scanning_configuration {
    scan_on_push = true
  }
}

output "repository_url" {
  description = "Private ECR repository URL for the lab app."
  value       = aws_ecr_repository.app.repository_url
}
