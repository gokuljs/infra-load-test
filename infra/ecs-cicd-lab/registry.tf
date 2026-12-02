resource "aws_ecr_repository" "app" {
  name                 = local.name
  image_tag_mutability = "IMMUTABLE"
  force_delete         = true

  encryption_configuration {
    encryption_type = "AES256"
  }

  image_scanning_configuration {
    scan_on_push = true
  }
}

locals {
  app_image_context = "${path.module}/../../apps/ecs-cicd-lab"
  app_image_files   = ["Dockerfile", "server.js"]
  app_image_tag = "lab-${sha256(jsonencode({
    files     = { for file in local.app_image_files : file => filesha256("${local.app_image_context}/${file}") }
    publisher = filesha256("${path.module}/../../scripts/publish-image.sh")
  }))}"
}

resource "terraform_data" "app_image" {
  triggers_replace = local.app_image_tag

  lifecycle {
    replace_triggered_by = [aws_ecr_repository.app]
  }

  provisioner "local-exec" {
    command     = "bash scripts/publish-image.sh --digest-only"
    working_dir = abspath("${path.module}/../..")

    environment = {
      APP_AWS_ACCOUNT_ID     = var.aws_account_id
      APP_AWS_REGION         = var.aws_region
      APP_ECR_REPOSITORY_URL = aws_ecr_repository.app.repository_url
      APP_IMAGE_CONTEXT      = abspath(local.app_image_context)
      APP_IMAGE_TAG          = local.app_image_tag
    }
  }
}

data "aws_ecr_image" "app" {
  registry_id     = var.aws_account_id
  repository_name = aws_ecr_repository.app.name
  image_tag       = local.app_image_tag

  depends_on = [terraform_data.app_image]
}
