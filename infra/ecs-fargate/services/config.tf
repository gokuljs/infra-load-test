terraform {
  required_version = ">= 1.10.0, < 2.0.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

provider "aws" {
  region              = var.aws_region
  allowed_account_ids = [var.aws_account_id]

  default_tags {
    tags = {
      Project     = "1million-testing"
      Environment = "fargate-test"
      ManagedBy   = "terraform"
    }
  }
}

locals {
  name                = "1million-fargate-test"
  app_port            = 3000
  max_tasks           = 4
  requests_per_minute = 600
  log_retention_days  = 14
  apps = {
    nodejs = {
      listener_port          = 80
      min_tasks              = var.node_rollout ? 2 : 1
      deployment_min_healthy = var.node_rollout ? 50 : 0
    }
    go = {
      listener_port          = 8080
      min_tasks              = 2
      deployment_min_healthy = 50
    }
  }
}
