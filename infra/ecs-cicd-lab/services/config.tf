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
      Environment = "ecs-cicd-lab"
      ManagedBy   = "terraform"
    }
  }
}

locals {
  name      = "1million-ecs-cicd-lab"
  app_port  = 3000
  min_tasks = 2
}
