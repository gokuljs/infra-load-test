mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = { names = ["us-east-1b", "us-east-1a"] }
  }

  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }

  mock_resource "aws_lb" {
    defaults = {
      arn        = "arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/mock/1234"
      arn_suffix = "app/mock/1234"
      dns_name   = "mock.example.com"
    }
  }

  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::123456789012:role/mock" }
  }

  mock_resource "aws_ecs_cluster" {
    defaults = { arn = "arn:aws:ecs:us-east-1:123456789012:cluster/mock" }
  }

  mock_resource "aws_ecs_task_definition" {
    defaults = { arn = "arn:aws:ecs:us-east-1:123456789012:task-definition/mock:1" }
  }
}

override_resource {
  target = aws_lb_target_group.app["nodejs"]
  values = {
    arn        = "arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/nodejs/1234"
    arn_suffix = "targetgroup/nodejs/1234"
  }
}

override_data {
  target = data.aws_ecr_repository.app["nodejs"]
  values = {
    arn            = "arn:aws:ecr:us-east-1:123456789012:repository/1million-fargate-test-nodejs"
    repository_url = "123456789012.dkr.ecr.us-east-1.amazonaws.com/1million-fargate-test-nodejs"
  }
}

variables {
  aws_region     = "us-east-1"
  aws_account_id = "123456789012"
  image_digests = {
    nodejs = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  }
}

run "steady_state" {
  command = apply

  assert {
    condition = (
      toset(keys(aws_ecs_service.app)) == toset(["nodejs"]) &&
      aws_ecs_service.app["nodejs"].desired_count == 1 &&
      aws_appautoscaling_target.app["nodejs"].min_capacity == 1
    )
    error_message = "Keep only one Node.js task at baseline."
  }

  assert {
    condition = alltrue([
      for name, service in aws_ecs_service.app : (
        service.launch_type == "FARGATE" &&
        service.deployment_minimum_healthy_percent == 0 &&
        service.deployment_maximum_percent == 100 &&
        service.availability_zone_rebalancing == "DISABLED" &&
        aws_appautoscaling_target.app[name].max_capacity == 4
      )
    ])
    error_message = "The Node.js service needs the four-task scaling cap and deployments without surge."
  }

  assert {
    condition = alltrue([
      for name, policy in aws_appautoscaling_policy.requests : (
        policy.policy_type == "TargetTrackingScaling" &&
        one(policy.target_tracking_scaling_policy_configuration).target_value == 600 &&
        one(policy.target_tracking_scaling_policy_configuration).scale_out_cooldown == 60 &&
        one(policy.target_tracking_scaling_policy_configuration).scale_in_cooldown == 300 &&
        one(one(policy.target_tracking_scaling_policy_configuration).predefined_metric_specification).predefined_metric_type == "ALBRequestCountPerTarget" &&
        one(one(policy.target_tracking_scaling_policy_configuration).predefined_metric_specification).resource_label == "app/mock/1234/${aws_lb_target_group.app[name].arn_suffix}"
      )
    ])
    error_message = "The Node.js service must track its target group's request rate."
  }

  assert {
    condition = alltrue([
      for name, task in aws_ecs_task_definition.app : (
        task.cpu == "256" && task.memory == "1024" && task.network_mode == "awsvpc" &&
        one(task.runtime_platform).cpu_architecture == "X86_64" &&
        one(task.runtime_platform).operating_system_family == "LINUX" &&
        one(jsondecode(task.container_definitions)).image == "123456789012.dkr.ecr.us-east-1.amazonaws.com/1million-fargate-test-${name}@${var.image_digests[name]}" &&
        one(aws_ecs_service.app[name].load_balancer).container_port == 3000
      )
    ])
    error_message = "The Node.js service must run its published digest in the configured Fargate task size."
  }

  assert {
    condition = (
      toset([for subnet in aws_subnet.app : subnet.availability_zone]) == toset(["us-east-1a", "us-east-1b"]) &&
      toset(keys(output.service_urls)) == toset(["nodejs"]) &&
      output.service_urls.nodejs == "http://mock.example.com" &&
      aws_vpc_security_group_ingress_rule.task_from_alb.referenced_security_group_id == aws_security_group.alb.id
    )
    error_message = "Expose Node.js through the ALB across two zones and restrict task ingress to the ALB."
  }

  assert {
    condition = alltrue([
      for name in ["nodejs"] : contains(
        [for setting in one(jsondecode(aws_ecs_task_definition.app[name].container_definitions)).environment : "${setting.name}=${setting.value}"],
        "INFLIGHT_METRICS_ENABLED=1",
        ) && contains(
        [for setting in one(jsondecode(aws_ecs_task_definition.app[name].container_definitions)).environment : "${setting.name}=${setting.value}"],
        "DIAGNOSTICS_ENABLED=1",
      )
    ])
    error_message = "Enable in-flight and request-path diagnostics in the Node.js container."
  }

  assert {
    condition = (
      one(aws_lb.app.access_logs).enabled &&
      one(aws_lb.app.health_check_logs).enabled &&
      one(aws_lb.app.access_logs).bucket == aws_s3_bucket.alb_logs.bucket &&
      one(aws_lb.app.health_check_logs).bucket == aws_s3_bucket.alb_logs.bucket &&
      jsondecode(aws_s3_bucket_policy.alb_logs.policy).Statement[0].Principal.Service == "logdelivery.elasticloadbalancing.amazonaws.com"
    )
    error_message = "Enable ALB access and health-check logs in the restricted S3 bucket."
  }

  assert {
    condition = alltrue([
      for name in ["nodejs"] : (
        toset(flatten([
          for widget in jsondecode(aws_cloudwatch_dashboard.app.dashboard_body).widgets :
          widget.properties.title == "${name} target response time" ? [for metric in widget.properties.metrics : metric[6].stat] : []
        ])) == toset(["p50", "p90", "p95", "p99"]) &&
        length([
          for widget in jsondecode(aws_cloudwatch_dashboard.app.dashboard_body).widgets : widget
          if widget.type == "log" && widget.properties.title == "${name} CPU utilization by task" && strcontains(widget.properties.query, "bin(1m), TaskId")
        ]) == 1 &&
        length([
          for widget in jsondecode(aws_cloudwatch_dashboard.app.dashboard_body).widgets : widget
          if widget.type == "log" && widget.properties.title == "${name} peak HTTP requests in progress by task" && strcontains(widget.properties.query, "bin(10s), @logStream")
        ]) == 1
      )
    ])
    error_message = "Show Node.js latency percentiles, task CPU, and concurrent requests."
  }

  assert {
    condition = alltrue([
      for metric_name, stat in {
        CapacityUtilization     = "Maximum"
        PeakLCUs                = "Sum"
        NewConnectionCount      = "Sum"
        RejectedConnectionCount = "Sum"
        ProcessedBytes          = "Sum"
        } : sum([
          for widget in jsondecode(aws_cloudwatch_dashboard.app.dashboard_body).widgets : length([
            for metric in try(widget.properties.metrics, []) : metric
            if metric[0] == "AWS/ApplicationELB" &&
            metric[1] == metric_name &&
            metric[2] == "LoadBalancer" &&
            metric[3] == aws_lb.app.arn_suffix &&
            try(metric[4].stat, "") == stat &&
            try(widget.properties.period, 0) == 60
          ])
      ]) == 1
    ])
    error_message = "Show ALB capacity, connection, and byte metrics with correct statistics and dimensions."
  }
}

run "node_rollout" {
  command = plan

  variables {
    node_rollout = true
  }

  assert {
    condition = (
      aws_appautoscaling_target.app["nodejs"].min_capacity == 2 &&
      aws_appautoscaling_target.app["nodejs"].max_capacity == 4 &&
      aws_ecs_service.app["nodejs"].deployment_minimum_healthy_percent == 50 &&
      aws_ecs_service.app["nodejs"].deployment_maximum_percent == 100 &&
      aws_ecs_service.app["nodejs"].desired_count == 1
    )
    error_message = "Warm Node.js via autoscaling without taking ownership of the live desired count."
  }
}

run "public_ingress" {
  command = plan

  assert {
    condition = (
      aws_lb.app.internal == false &&
      toset(keys(aws_vpc_security_group_ingress_rule.client)) == toset(["nodejs"]) &&
      aws_vpc_security_group_ingress_rule.client["nodejs"].cidr_ipv4 == "0.0.0.0/0" &&
      aws_vpc_security_group_ingress_rule.client["nodejs"].from_port == 80 &&
      aws_vpc_security_group_ingress_rule.client["nodejs"].to_port == 80
    )
    error_message = "Allow public HTTP ingress to Node.js on port 80."
  }
}
