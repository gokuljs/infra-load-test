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
      Environment = "load-test"
      ManagedBy   = "terraform"
    }
  }
}

data "aws_vpc" "default" {
  default = true
}

data "aws_subnet" "generator" {
  id = var.subnet_id
}

data "aws_key_pair" "ssh" {
  key_name = var.key_name
}

data "aws_ssm_parameter" "amazon_linux" {
  name            = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64"
  with_decryption = false
}

resource "aws_security_group" "generator" {
  name        = "1million-load-generator"
  description = "SSH access to the disposable load generator"
  vpc_id      = data.aws_vpc.default.id

  tags = { Name = "1million-load-generator" }
}

resource "aws_vpc_security_group_ingress_rule" "ssh" {
  security_group_id = aws_security_group.generator.id
  description       = "SSH from the test operator only"
  cidr_ipv4         = var.ssh_cidr
  ip_protocol       = "tcp"
  from_port         = 22
  to_port           = 22
}

resource "aws_vpc_security_group_egress_rule" "outbound" {
  security_group_id = aws_security_group.generator.id
  description       = "Allow package installation and ALB test traffic"
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
}

resource "aws_instance" "generator" {
  ami                         = data.aws_ssm_parameter.amazon_linux.value
  instance_type               = var.instance_type
  subnet_id                   = data.aws_subnet.generator.id
  vpc_security_group_ids      = [aws_security_group.generator.id]
  associate_public_ip_address = true
  key_name                    = data.aws_key_pair.ssh.key_name

  user_data                   = file("${path.module}/templates/bootstrap.sh")
  user_data_replace_on_change = true

  root_block_device {
    volume_type           = "gp3"
    volume_size           = 20
    encrypted             = true
    delete_on_termination = true
  }

  metadata_options {
    http_endpoint = "enabled"
    http_tokens   = "required"
  }

  # Package installation starts during boot; wait for outbound access first.
  depends_on = [
    aws_vpc_security_group_ingress_rule.ssh,
    aws_vpc_security_group_egress_rule.outbound,
  ]

  lifecycle {
    precondition {
      condition     = data.aws_subnet.generator.vpc_id == data.aws_vpc.default.id
      error_message = "The chosen subnet must belong to the default VPC."
    }
  }

  tags = { Name = "1million-load-generator" }
}
