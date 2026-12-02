output "repository_url" {
  description = "Private ECR repository URL for the lab app."
  value       = aws_ecr_repository.app.repository_url
}

output "app_url" {
  description = "HTTP base URL of the lab app."
  value       = "http://${aws_lb.app.dns_name}"
}

output "cluster_name" {
  description = "ECS cluster containing the lab service."
  value       = aws_ecs_cluster.app.name
}

output "service_name" {
  description = "ECS service running the lab app."
  value       = aws_ecs_service.app.name
}

output "target_group_arn" {
  description = "ALB target group for inspecting task health."
  value       = aws_lb_target_group.app.arn
}

output "image_digest" {
  description = "ECR digest configured for the lab service by Terraform."
  value       = data.aws_ecr_image.app.image_digest
}

output "release_tag" {
  description = "ECR tag generated from the lab app build inputs."
  value       = local.app_image_tag
}
