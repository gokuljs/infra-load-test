data "aws_partition" "current" {}

data "aws_ecr_repository" "app" {
  for_each = local.apps

  name        = "${local.name}-${each.key}"
  registry_id = var.aws_account_id
}

data "aws_ecr_image" "app" {
  for_each = local.apps

  registry_id     = var.aws_account_id
  repository_name = data.aws_ecr_repository.app[each.key].name
  image_digest    = var.image_digests[each.key]
}

resource "aws_cloudwatch_log_group" "app" {
  for_each = local.apps

  name              = "/ecs/${local.name}/${each.key}"
  retention_in_days = local.log_retention_days
}

resource "aws_cloudwatch_log_group" "performance" {
  name              = "/aws/ecs/containerinsights/${local.name}/performance"
  retention_in_days = local.log_retention_days
}

resource "aws_iam_role" "execution" {
  for_each = local.apps

  name = "${local.name}-${each.key}-exec"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Condition = {
        StringEquals = { "aws:SourceAccount" = var.aws_account_id }
        ArnLike = {
          "aws:SourceArn" = "arn:${data.aws_partition.current.partition}:ecs:${var.aws_region}:${var.aws_account_id}:*"
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "execution" {
  for_each = local.apps

  name = "ecr-pull-and-logs"
  role = aws_iam_role.execution[each.key].name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "ecr:GetAuthorizationToken"
        Resource = "*"
      },
      {
        Effect   = "Allow"
        Action   = ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"]
        Resource = data.aws_ecr_repository.app[each.key].arn
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.app[each.key].arn}:log-stream:*"
      },
    ]
  })
}

resource "aws_ecs_cluster" "app" {
  name = local.name

  setting {
    name  = "containerInsights"
    value = "enabled"
  }

  depends_on = [aws_cloudwatch_log_group.performance]
}

resource "aws_ecs_task_definition" "app" {
  for_each = local.apps

  family                   = "${local.name}-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = "256"
  memory                   = "1024"
  execution_role_arn       = aws_iam_role.execution[each.key].arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }

  lifecycle {
    create_before_destroy = true
  }

  container_definitions = jsonencode([{
    name                   = each.key
    image                  = "${data.aws_ecr_repository.app[each.key].repository_url}@${data.aws_ecr_image.app[each.key].image_digest}"
    essential              = true
    readonlyRootFilesystem = true
    stopTimeout            = 45
    linuxParameters        = { initProcessEnabled = true }

    portMappings = [{ containerPort = local.app_port, protocol = "tcp" }]
    environment = concat(
      [
        { name = "HOST", value = "0.0.0.0" },
        { name = "PORT", value = tostring(local.app_port) },
        { name = "INFLIGHT_METRICS_ENABLED", value = "1" },
      ],
      each.key == "nodejs" ? [{ name = "LOG_LEVEL", value = "warn" }] : [],
    )

    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.app[each.key].name
        awslogs-region        = var.aws_region
        awslogs-stream-prefix = "app"
        mode                  = "non-blocking"
        max-buffer-size       = "4m"
      }
    }
  }])
}

resource "aws_ecs_service" "app" {
  for_each = local.apps

  name                               = "${local.name}-${each.key}"
  cluster                            = aws_ecs_cluster.app.arn
  task_definition                    = aws_ecs_task_definition.app[each.key].arn
  launch_type                        = "FARGATE"
  platform_version                   = "LATEST"
  desired_count                      = each.value.min_tasks
  deployment_minimum_healthy_percent = each.value.deployment_min_healthy
  deployment_maximum_percent         = 100
  availability_zone_rebalancing      = "DISABLED"
  health_check_grace_period_seconds  = 45
  enable_ecs_managed_tags            = true
  propagate_tags                     = "SERVICE"
  wait_for_steady_state              = true

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    assign_public_ip = true
    subnets          = [for subnet in aws_subnet.app : subnet.id]
    security_groups  = [aws_security_group.task.id]
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.app[each.key].arn
    container_name   = each.key
    container_port   = local.app_port
  }

  lifecycle {
    ignore_changes = [desired_count]
  }

  depends_on = [
    aws_iam_role_policy.execution,
    aws_lb_listener.app,
    aws_vpc_security_group_egress_rule.alb_to_task,
    aws_vpc_security_group_egress_rule.task_https,
    aws_vpc_security_group_ingress_rule.task_from_alb,
  ]
}

resource "aws_appautoscaling_target" "app" {
  for_each = local.apps

  service_namespace  = "ecs"
  scalable_dimension = "ecs:service:DesiredCount"
  resource_id        = "service/${aws_ecs_cluster.app.name}/${aws_ecs_service.app[each.key].name}"
  min_capacity       = each.value.min_tasks
  max_capacity       = local.max_tasks
}

resource "aws_appautoscaling_policy" "requests" {
  for_each = local.apps

  name               = "${local.name}-${each.key}-requests"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = aws_appautoscaling_target.app[each.key].service_namespace
  scalable_dimension = aws_appautoscaling_target.app[each.key].scalable_dimension
  resource_id        = aws_appautoscaling_target.app[each.key].resource_id

  target_tracking_scaling_policy_configuration {
    target_value       = local.requests_per_minute
    scale_out_cooldown = 60
    scale_in_cooldown  = 300

    predefined_metric_specification {
      predefined_metric_type = "ALBRequestCountPerTarget"
      resource_label         = "${aws_lb.app.arn_suffix}/${aws_lb_target_group.app[each.key].arn_suffix}"
    }
  }
}
