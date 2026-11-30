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
    start          = "-PT1H"
    periodOverride = "inherit"
    widgets = concat(flatten([
      for row, name in ["nodejs", "go"] : [
        {
          type = "metric", x = 0, y = row * 24, width = 12, height = 6
          properties = {
            title  = "${name} tasks and healthy targets"
            region = var.aws_region
            period = 60
            yAxis  = { left = { min = 0 } }
            metrics = [
              ["ECS/ContainerInsights", "DesiredTaskCount", "ClusterName", aws_ecs_cluster.app.name, "ServiceName", aws_ecs_service.app[name].name, { stat = "Maximum", label = "Desired tasks" }],
              ["ECS/ContainerInsights", "RunningTaskCount", "ClusterName", aws_ecs_cluster.app.name, "ServiceName", aws_ecs_service.app[name].name, { stat = "Maximum", label = "Running tasks" }],
              ["ECS/ContainerInsights", "PendingTaskCount", "ClusterName", aws_ecs_cluster.app.name, "ServiceName", aws_ecs_service.app[name].name, { stat = "Maximum", label = "Pending tasks" }],
              ["AWS/ApplicationELB", "HealthyHostCount", "LoadBalancer", aws_lb.app.arn_suffix, "TargetGroup", aws_lb_target_group.app[name].arn_suffix, { stat = "Minimum", label = "Healthy targets" }],
            ]
          }
        },
        {
          type = "metric", x = 12, y = row * 24, width = 12, height = 6
          properties = {
            title  = "${name} CPU and memory utilization"
            region = var.aws_region
            period = 60
            yAxis  = { left = { min = 0, max = 100 } }
            metrics = [
              ["AWS/ECS", "CPUUtilization", "ClusterName", aws_ecs_cluster.app.name, "ServiceName", aws_ecs_service.app[name].name, { stat = "Average", label = "CPU average" }],
              ["AWS/ECS", "CPUUtilization", "ClusterName", aws_ecs_cluster.app.name, "ServiceName", aws_ecs_service.app[name].name, { stat = "Maximum", label = "CPU busiest task" }],
              ["AWS/ECS", "MemoryUtilization", "ClusterName", aws_ecs_cluster.app.name, "ServiceName", aws_ecs_service.app[name].name, { stat = "Average", label = "Memory average" }],
              ["AWS/ECS", "MemoryUtilization", "ClusterName", aws_ecs_cluster.app.name, "ServiceName", aws_ecs_service.app[name].name, { stat = "Maximum", label = "Memory busiest task" }],
            ]
          }
        },
        {
          type = "metric", x = 0, y = row * 24 + 6, width = 12, height = 6
          properties = {
            title  = "${name} total requests per minute"
            region = var.aws_region
            period = 60
            yAxis  = { left = { min = 0 } }
            metrics = [
              ["AWS/ApplicationELB", "RequestCount", "LoadBalancer", aws_lb.app.arn_suffix, "TargetGroup", aws_lb_target_group.app[name].arn_suffix, { stat = "Sum", label = "Requests" }],
            ]
          }
        },
        {
          type = "metric", x = 12, y = row * 24 + 6, width = 12, height = 6
          properties = {
            title       = "${name} requests per healthy target per minute"
            region      = var.aws_region
            period      = 60
            yAxis       = { left = { min = 0 } }
            annotations = { horizontal = [{ value = local.requests_per_minute, label = "Scaling target per task" }] }
            metrics = [
              ["AWS/ApplicationELB", "RequestCountPerTarget", "LoadBalancer", aws_lb.app.arn_suffix, "TargetGroup", aws_lb_target_group.app[name].arn_suffix, { stat = "Sum", label = "Requests per target" }],
            ]
          }
        },
        {
          type = "metric", x = 0, y = row * 24 + 12, width = 12, height = 6
          properties = {
            title  = "${name} target response time"
            region = var.aws_region
            period = 60
            yAxis  = { left = { min = 0 } }
            metrics = [
              ["AWS/ApplicationELB", "TargetResponseTime", "LoadBalancer", aws_lb.app.arn_suffix, "TargetGroup", aws_lb_target_group.app[name].arn_suffix, { stat = "p50", label = "p50" }],
              ["AWS/ApplicationELB", "TargetResponseTime", "LoadBalancer", aws_lb.app.arn_suffix, "TargetGroup", aws_lb_target_group.app[name].arn_suffix, { stat = "p90", label = "p90" }],
              ["AWS/ApplicationELB", "TargetResponseTime", "LoadBalancer", aws_lb.app.arn_suffix, "TargetGroup", aws_lb_target_group.app[name].arn_suffix, { stat = "p95", label = "p95" }],
              ["AWS/ApplicationELB", "TargetResponseTime", "LoadBalancer", aws_lb.app.arn_suffix, "TargetGroup", aws_lb_target_group.app[name].arn_suffix, { stat = "p99", label = "p99" }],
            ]
          }
        },
        {
          type = "metric", x = 12, y = row * 24 + 12, width = 12, height = 6
          properties = {
            title  = "${name} target errors per minute"
            region = var.aws_region
            period = 60
            yAxis  = { left = { min = 0 } }
            metrics = [
              ["AWS/ApplicationELB", "HTTPCode_Target_4XX_Count", "LoadBalancer", aws_lb.app.arn_suffix, "TargetGroup", aws_lb_target_group.app[name].arn_suffix, { stat = "Sum", label = "Target 4xx" }],
              ["AWS/ApplicationELB", "HTTPCode_Target_5XX_Count", "LoadBalancer", aws_lb.app.arn_suffix, "TargetGroup", aws_lb_target_group.app[name].arn_suffix, { stat = "Sum", label = "Target 5xx" }],
              ["AWS/ApplicationELB", "TargetConnectionErrorCount", "LoadBalancer", aws_lb.app.arn_suffix, "TargetGroup", aws_lb_target_group.app[name].arn_suffix, { stat = "Sum", label = "Target connection errors" }],
            ]
          }
        },
        {
          type = "log", x = 0, y = row * 24 + 18, width = 12, height = 6
          properties = {
            title  = "${name} CPU utilization by task"
            region = var.aws_region
            view   = "timeSeries"
            query  = "SOURCE '${aws_cloudwatch_log_group.performance.name}' | filter Type = \"Task\" and TaskDefinitionFamily = \"${local.name}-${name}\" and CpuReserved > 0 | fields CpuUtilized * 100 / CpuReserved as CPUPercentSample | stats max(CPUPercentSample) as CPUPercent by bin(1m), TaskId"
          }
        },
        {
          type = "log", x = 12, y = row * 24 + 18, width = 12, height = 6
          properties = {
            title  = "${name} peak HTTP requests in progress by task"
            region = var.aws_region
            view   = "timeSeries"
            query  = "SOURCE '${aws_cloudwatch_log_group.app[name].name}' | filter kind = \"inflight\" | stats max(peak) as PeakInFlight by bin(10s), @logStream"
          }
        },
      ]
      ]), [
      {
        type = "metric", x = 0, y = 48, width = 12, height = 6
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
      {
        type = "metric", x = 12, y = 48, width = 12, height = 6
        properties = {
          title  = "Shared TCP connections for Node.js and Go, including idle"
          region = var.aws_region
          period = 60
          yAxis  = { left = { min = 0 } }
          metrics = [
            ["AWS/ApplicationELB", "ActiveConnectionCount", "LoadBalancer", aws_lb.app.arn_suffix, { stat = "Sum", label = "Active TCP connections" }],
          ]
        }
      },
      {
        type = "metric", x = 0, y = 54, width = 12, height = 6
        properties = {
          title  = "Shared ALB capacity utilization (%)"
          region = var.aws_region
          period = 60
          yAxis  = { left = { min = 0, max = 100 } }
          metrics = [
            ["AWS/ApplicationELB", "CapacityUtilization", "LoadBalancer", aws_lb.app.arn_suffix, { stat = "Maximum", label = "Available ALB capacity used" }],
          ]
        }
      },
      {
        type = "metric", x = 12, y = 54, width = 12, height = 6
        properties = {
          title  = "Shared ALB peak LCUs"
          region = var.aws_region
          period = 60
          yAxis  = { left = { min = 0 } }
          metrics = [
            ["AWS/ApplicationELB", "PeakLCUs", "LoadBalancer", aws_lb.app.arn_suffix, { stat = "Sum", label = "Peak LCUs" }],
          ]
        }
      },
      {
        type = "metric", x = 0, y = 60, width = 12, height = 6
        properties = {
          title  = "Shared ALB new and rejected connections per minute"
          region = var.aws_region
          period = 60
          yAxis  = { left = { min = 0 }, right = { min = 0 } }
          metrics = [
            ["AWS/ApplicationELB", "NewConnectionCount", "LoadBalancer", aws_lb.app.arn_suffix, { stat = "Sum", label = "New TCP connections" }],
            ["AWS/ApplicationELB", "RejectedConnectionCount", "LoadBalancer", aws_lb.app.arn_suffix, { stat = "Sum", label = "ALB rejected connections", yAxis = "right" }],
          ]
        }
      },
      {
        type = "metric", x = 12, y = 60, width = 12, height = 6
        properties = {
          title  = "Shared ALB processed bytes per minute"
          region = var.aws_region
          period = 60
          yAxis  = { left = { min = 0 } }
          metrics = [
            ["AWS/ApplicationELB", "ProcessedBytes", "LoadBalancer", aws_lb.app.arn_suffix, { stat = "Sum", label = "Bytes processed" }],
          ]
        }
      },
    ])
  })
}
