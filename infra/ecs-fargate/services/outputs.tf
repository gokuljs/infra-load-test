output "service_urls" {
  description = "Allowlisted HTTP base URLs keyed by service."
  value = {
    for name, app in local.apps :
    name => "http://${aws_lb.app.dns_name}${app.listener_port == 80 ? "" : ":${app.listener_port}"}"
  }
}

output "cluster_name" {
  description = "ECS cluster containing the test services."
  value       = aws_ecs_cluster.app.name
}

output "service_names" {
  description = "ECS service names keyed by service."
  value       = { for name, service in aws_ecs_service.app : name => service.name }
}

output "target_group_arns" {
  description = "ALB target group ARNs keyed by service."
  value       = { for name, group in aws_lb_target_group.app : name => group.arn }
}

output "dashboard_name" {
  description = "CloudWatch dashboard for test task and ALB metrics."
  value       = aws_cloudwatch_dashboard.app.dashboard_name
}

output "alb_log_bucket" {
  description = "S3 bucket receiving ALB access and target health-check logs."
  value       = aws_s3_bucket.alb_logs.bucket
}

output "image_digests" {
  description = "Verified ECR digests deployed by these task definitions."
  value       = { for name, image in data.aws_ecr_image.app : name => image.image_digest }
}
