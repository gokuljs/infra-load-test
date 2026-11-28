locals {
  alarm_actions = var.alarm_topic_arn == null ? [] : [var.alarm_topic_arn]

  target_dimensions = {
    for name, group in aws_lb_target_group.app : name => {
      LoadBalancer = aws_lb.app.arn_suffix
      TargetGroup  = group.arn_suffix
    }
  }
}

resource "aws_cloudwatch_metric_alarm" "healthy" {
  for_each = local.apps

  alarm_name          = "${local.name}-${each.key}-no-healthy-targets"
  alarm_description   = "The ${each.key} service has fewer than one healthy target."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HealthyHostCount"
  dimensions          = local.target_dimensions[each.key]
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 2
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "target_5xx" {
  for_each = local.apps

  alarm_name          = "${local.name}-${each.key}-target-5xx"
  alarm_description   = "A ${each.key} target returned an HTTP 5xx response."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HTTPCode_Target_5XX_Count"
  dimensions          = local.target_dimensions[each.key]
  statistic           = "Sum"
  period              = 60
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "alb_5xx" {
  alarm_name          = "${local.name}-alb-5xx"
  alarm_description   = "The shared load balancer returned an HTTP 5xx response."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HTTPCode_ELB_5XX_Count"
  dimensions          = { LoadBalancer = aws_lb.app.arn_suffix }
  statistic           = "Sum"
  period              = 60
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

resource "aws_cloudwatch_dashboard" "app" {
  dashboard_name = local.name
  dashboard_body = jsonencode({
    widgets = concat(flatten([
      for row, name in ["nodejs", "go"] : [
        {
          type = "metric", x = 0, y = row * 6, width = 8, height = 6
          properties = {
            title  = "${name} tasks"
            region = var.aws_region
            period = 60
            yAxis  = { left = { min = 0 } }
            metrics = [
              ["ECS/ContainerInsights", "DesiredTaskCount", "ClusterName", aws_ecs_cluster.app.name, "ServiceName", aws_ecs_service.app[name].name],
              ["ECS/ContainerInsights", "RunningTaskCount", "ClusterName", aws_ecs_cluster.app.name, "ServiceName", aws_ecs_service.app[name].name],
            ]
          }
        },
        {
          type = "metric", x = 8, y = row * 6, width = 8, height = 6
          properties = {
            title  = "${name} traffic and healthy targets"
            region = var.aws_region
            period = 60
            yAxis  = { left = { min = 0 }, right = { min = 0 } }
            metrics = [
              ["AWS/ApplicationELB", "HealthyHostCount", "LoadBalancer", aws_lb.app.arn_suffix, "TargetGroup", aws_lb_target_group.app[name].arn_suffix, { stat = "Minimum" }],
              ["AWS/ApplicationELB", "RequestCountPerTarget", "LoadBalancer", aws_lb.app.arn_suffix, "TargetGroup", aws_lb_target_group.app[name].arn_suffix, { stat = "Sum", yAxis = "right" }],
            ]
          }
        },
        {
          type = "metric", x = 16, y = row * 6, width = 8, height = 6
          properties = {
            title  = "${name} latency and target errors"
            region = var.aws_region
            period = 60
            yAxis  = { left = { min = 0 }, right = { min = 0 } }
            metrics = [
              ["AWS/ApplicationELB", "TargetResponseTime", "LoadBalancer", aws_lb.app.arn_suffix, "TargetGroup", aws_lb_target_group.app[name].arn_suffix, { stat = "p95" }],
              ["AWS/ApplicationELB", "HTTPCode_Target_5XX_Count", "LoadBalancer", aws_lb.app.arn_suffix, "TargetGroup", aws_lb_target_group.app[name].arn_suffix, { stat = "Sum", yAxis = "right" }],
            ]
          }
        },
      ]
      ]), [
      {
        type = "metric", x = 0, y = 12, width = 24, height = 6
        properties = {
          title  = "Shared load balancer errors"
          region = var.aws_region
          period = 60
          stat   = "Sum"
          yAxis  = { left = { min = 0 } }
          metrics = [
            ["AWS/ApplicationELB", "HTTPCode_ELB_5XX_Count", "LoadBalancer", aws_lb.app.arn_suffix],
          ]
        }
      },
    ])
  })
}
