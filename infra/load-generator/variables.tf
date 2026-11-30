variable "aws_region" {
  description = "AWS region for the separate load-generator instance."
  type        = string
  default     = "us-east-1"
  nullable    = false
}

variable "aws_account_id" {
  description = "AWS account authorized to host the test instance."
  type        = string
  default     = "837284256699"
  nullable    = false

  validation {
    condition     = can(regex("^[0-9]{12}$", var.aws_account_id))
    error_message = "Provide a 12-digit AWS account ID."
  }
}

variable "subnet_id" {
  description = "Public subnet in the default VPC. The default is in us-east-1a for this account."
  type        = string
  default     = "subnet-0fb9ad1f70f78edc3"
  nullable    = false
}

variable "key_name" {
  description = "Existing EC2 SSH key pair. The matching private key is ~/.ssh/node-test.pem."
  type        = string
  default     = "node-test"
  nullable    = false
}

variable "ssh_cidr" {
  description = "Current public IPv4 address of the SSH client, expressed as a /32."
  type        = string
  default     = "49.206.129.251/32"
  nullable    = false

  validation {
    condition     = can(cidrnetmask(var.ssh_cidr)) && endswith(var.ssh_cidr, "/32")
    error_message = "Use a single public IPv4 address with /32, such as 203.0.113.10/32."
  }
}

variable "instance_type" {
  description = "EC2 size for the load generator. c8i.xlarge has four vCPUs and 8 GiB RAM."
  type        = string
  default     = "c8i.xlarge"
  nullable    = false
}
