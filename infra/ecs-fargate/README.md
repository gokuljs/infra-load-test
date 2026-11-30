# Disposable Node.js ECS Fargate stack

One Node.js ECS service runs behind a public Application Load Balancer on port 80. The tasks listen on port 3000 and accept inbound traffic only from the load balancer. The load balancer is open to the internet. Tasks use public IPv4 addresses for outbound HTTPS to ECR and CloudWatch.

| Idle tasks | Maximum tasks | Task size | Scaling target |
| ---: | ---: | --- | --- |
| 1 | 4 | 0.25 vCPU, 1 GiB RAM | 600 requests per healthy target per minute |

The scale-out cooldown is 60 seconds and the scale-in cooldown is 300 seconds. CloudWatch metrics and scaling decisions can lag the requests by a few minutes.

## First deployment

Run from the repository root with Terraform 1.10+, AWS CLI v2, Docker with Buildx, Node.js, and jq. Terraform defaults to account `837284256699` in `us-east-1`. Select your AWS profile if needed and verify the account before applying:

```sh
# export AWS_PROFILE=your-lab-profile
export AWS_PAGER=''
export TF_VAR_node_rollout=false
aws sts get-caller-identity --region "${TF_VAR_aws_region:-us-east-1}" --query Account --output text
```

For another account or region, set `TF_VAR_aws_account_id` and `TF_VAR_aws_region` before either Terraform apply. The deployment role needs `ecs:ListServiceDeployments` and `ecs:DescribeServiceDeployments` because Terraform waits for a steady service.

```sh
terraform -chdir=infra/ecs-fargate/registry init
terraform -chdir=infra/ecs-fargate/registry plan -out=registry.tfplan
terraform -chdir=infra/ecs-fargate/registry apply registry.tfplan

release_tag="test-$(git rev-parse --short HEAD)-$(date -u +%Y%m%dT%H%M%SZ)"
export TF_VAR_image_digests="$(bash scripts/publish-fargate-images.sh "$release_tag")"

terraform -chdir=infra/ecs-fargate/services init
terraform -chdir=infra/ecs-fargate/services plan -out=services.tfplan
terraform -chdir=infra/ecs-fargate/services apply services.tfplan
```

Keep the local state files and the image digest input until teardown. After deployment, recover the digest with `terraform -chdir=infra/ecs-fargate/services output -json image_digests`.

## Update an existing two-service stack

The new configuration removes the Go ECS service, listener on port 8080, target group, scaling policy, security group rule, log group, and dashboard graphs. Apply the services root first, then the registry root. The registry apply deletes the Go ECR repository and its images because that repository uses `force_delete = true`. Review both plans before applying.

```sh
stack=infra/ecs-fargate/services
export TF_VAR_image_digests="$(terraform -chdir="$stack" output -json image_digests | jq -c '{nodejs}')"
export TF_VAR_node_rollout=false
terraform -chdir="$stack" plan -out=node-only.tfplan
terraform -chdir="$stack" apply node-only.tfplan
terraform -chdir=infra/ecs-fargate/registry plan -out=node-only-registry.tfplan
terraform -chdir=infra/ecs-fargate/registry apply node-only-registry.tfplan
```

Check that the Node.js URL still responds:

```sh
node_url=$(terraform -chdir="$stack" output -json service_urls | jq -er .nodejs)
curl -fsS "$node_url/healthz"
```

## Observe and load test

Read the deployed identifiers into each shell used for monitoring:

```sh
stack=infra/ecs-fargate/services
node_url=$(terraform -chdir="$stack" output -json service_urls | jq -er .nodejs)
cluster=$(terraform -chdir="$stack" output -raw cluster_name)
node_service=$(terraform -chdir="$stack" output -json service_names | jq -er .nodejs)
node_target=$(terraform -chdir="$stack" output -json target_group_arns | jq -er .nodejs)
region=$(cut -d: -f4 <<< "$node_target")

show_capacity() {
  date -u
  aws ecs describe-services --region "$region" --cluster "$cluster" --services "$node_service" \
    --query 'services[].{Service:serviceName,Desired:desiredCount,Running:runningCount,Pending:pendingCount}' \
    --output table
  aws elbv2 describe-target-health --region "$region" --target-group-arn "$node_target" \
    --query 'TargetHealthDescriptions[].{Target:Target.Id,State:TargetHealth.State}' --output table
}

curl -fsS "$node_url/healthz"
show_capacity
```

Run a paced test:

```sh
node scripts/load-test.js "$node_url/api/ping" --duration 600 --rate 60
```

Run a concurrency sweep. The script first drives the service to four healthy targets:

```sh
bash scripts/capacity-sweep.sh
```

The sweep tests 32, 64, 128, 256, and 512 concurrent client requests for three minutes each. It stops at the first failed stage. Its highest zero-failure stage is a tested lower bound for this endpoint and client, not a fixed capacity limit.

To compare a sudden burst with a gradual ramp, run these yourself from the repository root. The ramp starts workers over 120 seconds and holds all 4,000 for the final 100 seconds:

```sh
mkdir -p loadtest/results
set -o pipefail
node scripts/load-test.js "$node_url/api/ping" --duration 100 --concurrency 4000 \
  | tee loadtest/results/nodejs-instant.log
node scripts/load-test.js "$node_url/api/ping" --duration 220 --ramp-up 120 --concurrency 4000 \
  | tee loadtest/results/nodejs-ramp.log
```

Record the healthy target count before each run and let ECS and the ALB return to a comparable baseline between runs. The runner prints five-second UTC failures by connection stage and destination IP, plus total successes and failures per destination IP. A comma-separated destination means a request tried multiple IPs; it does not identify which one failed. The separate `TCP attempt failures by IP` count shows connection failure or timeout events for each IP tried, including attempts that preceded a successful fallback. These counts can exceed the number of failed requests. `unresolved` means no IP could be identified. The runner also separates successful-response latency from latency of all attempts. `Peak client requests in flight` includes requests waiting for a socket; it is not the number being processed inside Node.js.

The CloudWatch dashboard shows task counts, healthy targets, average and busiest-task CPU and memory, requests per minute, latency percentiles, HTTP and connection errors, ALB capacity utilization, peak LCUs, new and rejected connections, and bytes processed. The per-task CPU graph reads Container Insights logs. The per-task HTTP requests-in-progress graph reads the app's five-second logs and excludes `/healthz`. ALB response time ends when response headers begin; the runner measures the full response. Inspect the same UTC minutes as the runner because a one-minute metric cannot identify the second of a failure.

View scaling activity with:

```sh
aws application-autoscaling describe-scaling-activities --region "$region" \
  --service-namespace ecs --scalable-dimension ecs:service:DesiredCount \
  --resource-id "service/$cluster/$node_service" --max-items 10
```

## Roll out and roll back Node.js

Save the current digest first. With one baseline task, warm a second healthy task before changing the image. `node_rollout=true` raises the scaling minimum to two and requires one healthy task during deployment.

```sh
stack=infra/ecs-fargate/services
previous_images=$(terraform -chdir="$stack" output -json image_digests)
export TF_VAR_image_digests="$previous_images"
export TF_VAR_node_rollout=true
aws ecs update-service --region "$region" --cluster "$cluster" \
  --service "$node_service" --desired-count 2 >/dev/null
show_capacity
```

After two targets are healthy, apply the rollout setting, publish the new image, and apply its digest:

```sh
terraform -chdir="$stack" apply
release_tag="test-$(git rev-parse --short HEAD)-$(date -u +%Y%m%dT%H%M%SZ)"
export TF_VAR_image_digests="$(bash scripts/publish-fargate-images.sh "$release_tag")"
terraform -chdir="$stack" apply
show_capacity
```

Verify the ECS primary deployment completed, the task definition uses the new digest, and at least two targets are healthy. Then restore the baseline:

```sh
export TF_VAR_node_rollout=false
terraform -chdir="$stack" apply
```

ECS attempts to roll back a failed deployment to its last completed version. To restore the previous image intentionally, set `TF_VAR_image_digests="$previous_images"` and apply using the same warm rollout procedure.

## Teardown

Stop any load generators. With the same AWS profile, region, account, and image digest input, destroy services before the registry:

```sh
terraform -chdir=infra/ecs-fargate/services plan -destroy -out=destroy.tfplan
terraform -chdir=infra/ecs-fargate/services apply destroy.tfplan
terraform -chdir=infra/ecs-fargate/registry plan -destroy -out=destroy.tfplan
terraform -chdir=infra/ecs-fargate/registry apply destroy.tfplan
```

After teardown, check that `terraform state list` is empty in both roots.
