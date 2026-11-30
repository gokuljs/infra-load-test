# Disposable ECS Fargate stack

Two on-demand ECS services share a public HTTP load balancer. Use its AWS hostname on port 80 for Node.js and port 8080 for Go. Both expose the same API paths. Anyone can reach these test endpoints. Tasks have public IPv4 addresses for outbound HTTPS to ECR and CloudWatch, and accept inbound traffic on port 3000 only from the load balancer.

| Service | Idle minimum | Maximum | Task size |
| --- | ---: | ---: | --- |
| Node.js | 1 | 4 | 0.25 vCPU, 1 GiB RAM |
| Go | 2 | 4 | 0.25 vCPU, 1 GiB RAM |

Each service tracks its own load balancer requests, targeting 600 requests per task per minute. The scale-out cooldown is 60 seconds and the scale-in cooldown is 300 seconds. Use test data over these HTTP endpoints.

## First deployment

Run the commands from the repository root in Bash or Zsh with Terraform 1.10+, AWS CLI v2, Docker with Buildx, Node.js, and jq. Terraform defaults to the Bootstrap lab account in `us-east-1`. Select your AWS profile if needed.

```sh
# export AWS_PROFILE=your-lab-profile
export AWS_PAGER=''
export TF_VAR_node_rollout=false

aws sts get-caller-identity --region "${TF_VAR_aws_region:-us-east-1}" --query Account --output text
```

Check the account returned by STS against the intended account. Both Terraform providers check the account, and the publisher checks your credentials against the account in the ECR repository URL. To use a different deployment target, export `TF_VAR_aws_account_id` and `TF_VAR_aws_region` before applying either Terraform configuration.
Terraform waits for ECS deployments to settle. The deployment role needs `ecs:ListServiceDeployments` and `ecs:DescribeServiceDeployments` for that check.

```sh
terraform -chdir=infra/ecs-fargate/registry init
terraform -chdir=infra/ecs-fargate/registry plan -out=registry.tfplan
terraform -chdir=infra/ecs-fargate/registry apply registry.tfplan
```

Publish both `linux/amd64` images. Use a new release tag for each changed build. Retrying the same tag reuses any image already published under that tag.

```sh
release_tag="test-$(git rev-parse --short HEAD)-$(date -u +%Y%m%dT%H%M%SZ)"
TF_VAR_image_digests=$(bash scripts/publish-fargate-images.sh "$release_tag")
export TF_VAR_image_digests

terraform -chdir=infra/ecs-fargate/services init
terraform -chdir=infra/ecs-fargate/services plan -out=services.tfplan
terraform -chdir=infra/ecs-fargate/services apply services.tfplan
```

Each root keeps its own local state. Keep both state files and the deployment inputs until teardown succeeds. The image digest map can be recovered from `terraform -chdir=infra/ecs-fargate/services output -json image_digests` after a successful apply.

## Update an existing stack with the monitoring changes

Run these commands from the repository root. Warm Node.js to two healthy tasks before the first apply. At its one-task baseline, the rollout settings cannot start a replacement task until a second task is running. The first apply then adds the dashboard and request-metric setting while keeping the current images. Terraform waits for each ECS deployment to settle.

```sh
stack=infra/ecs-fargate/services
export TF_VAR_image_digests="$(terraform -chdir="$stack" output -json image_digests)"
export TF_VAR_node_rollout=true
cluster=$(terraform -chdir="$stack" output -raw cluster_name)
node_service=$(terraform -chdir="$stack" output -json service_names | jq -r .nodejs)
node_target=$(terraform -chdir="$stack" output -json target_group_arns | jq -r .nodejs)
node_region=$(cut -d: -f4 <<< "$node_target")
aws ecs update-service --region "$node_region" --cluster "$cluster" \
  --service "$node_service" --desired-count 2 >/dev/null
```

Run this command until it shows `healthy` twice:

```sh
aws elbv2 describe-target-health --region "$node_region" --target-group-arn "$node_target" \
  --query 'TargetHealthDescriptions[].TargetHealth.State' --output text
```

Then apply Terraform and check the two targets again before publishing the new image.

```sh
terraform -chdir="$stack" apply
aws elbv2 describe-target-health --region "$node_region" --target-group-arn "$node_target" \
  --query 'TargetHealthDescriptions[].TargetHealth.State' --output text
```

After the target-health command shows `healthy` twice, publish and deploy Node.js, then Go. The digest map retains the previously deployed image for the other service at each step.

```sh
release_tag="metrics-$(date -u +%Y%m%dT%H%M%SZ)"
node_image=$(bash scripts/publish-fargate-images.sh "$release_tag" nodejs)
export TF_VAR_image_digests="$(jq -cn --argjson current "$TF_VAR_image_digests" \
  --argjson update "$node_image" '$current + $update')"
terraform -chdir="$stack" apply

go_image=$(bash scripts/publish-fargate-images.sh "$release_tag" go)
export TF_VAR_image_digests="$(jq -cn --argjson current "$TF_VAR_image_digests" \
  --argjson update "$go_image" '$current + $update')"
terraform -chdir="$stack" apply

export TF_VAR_node_rollout=false
terraform -chdir="$stack" apply
```

Check the dashboard and `/healthz` on both service URLs after the releases settle. The per-task request graphs stay empty until the updated application images are running and have received traffic.

## Observe and load-test

Read the URLs and AWS resource identifiers from the services root. Run this block in each shell you use for the test.

```sh
stack=infra/ecs-fargate/services
urls=$(terraform -chdir="$stack" output -json service_urls)
node_url=$(jq -r .nodejs <<< "$urls")
go_url=$(jq -r .go <<< "$urls")
cluster=$(terraform -chdir="$stack" output -raw cluster_name)
services=$(terraform -chdir="$stack" output -json service_names)
node_service=$(jq -r .nodejs <<< "$services")
go_service=$(jq -r .go <<< "$services")
targets=$(terraform -chdir="$stack" output -json target_group_arns)
node_target=$(jq -r .nodejs <<< "$targets")
go_target=$(jq -r .go <<< "$targets")
region=$(jq -er '.nodejs | split(":")[3]' <<< "$targets")

healthy_targets() {
  aws elbv2 describe-target-health --region "$region" --target-group-arn "$1" \
    --query 'length(TargetHealthDescriptions[?TargetHealth.State==`healthy`])' --output text
}

show_capacity() {
  date -u
  aws ecs describe-services --region "$region" --cluster "$cluster" \
    --services "$node_service" "$go_service" \
    --query 'services[].{Service:serviceName,Desired:desiredCount,Running:runningCount,Pending:pendingCount}' \
    --output table
  printf 'Healthy targets: Node.js %s, Go %s\n' \
    "$(healthy_targets "$node_target")" "$(healthy_targets "$go_target")"
}

curl -fsS "$node_url/healthz"
curl -fsS "$go_url/healthz"
show_capacity
```

Wait for one healthy Node.js task and two healthy Go tasks. Send 60 requests per second to each service for 10 minutes.

```sh
mkdir -p loadtest/results
node scripts/load-test.js "$node_url/api/ping" --duration 600 --rate 60 \
  >loadtest/results/fargate-nodejs.log 2>&1 &
node_load_pid=$!
node scripts/load-test.js "$go_url/api/ping" --duration 600 --rate 60 \
  >loadtest/results/fargate-go.log 2>&1 &
go_load_pid=$!
wait "$node_load_pid"; node_load_status=$?
wait "$go_load_pid"; go_load_status=$?
printf 'Load runner exit status: Node.js %s, Go %s\n' "$node_load_status" "$go_load_status"
```

While the requests run, sample ECS and ALB capacity in your other shell. Stop the sampling loop with Ctrl+C when the test is complete.

```sh
while true; do
  show_capacity
  sleep 30
done | tee loadtest/results/fargate-capacity.log
```

Check that both services reach four healthy targets and stay at or below four tasks each. Inspect the load runner logs for actual request rate, response status, failures, and latency. The `dashboard_name` Terraform output identifies the CloudWatch dashboard. View scaling history for each service.

The dashboard shows desired, running, pending, and healthy tasks; average and busiest-task CPU and memory; total and per-target requests; p50, p90, p95, and p99 response time; and HTTP and connection errors. It also shows the shared load balancer's capacity utilization, peak LCUs, new and rejected connections, and processed bytes. The per-task CPU chart reads Container Insights performance logs. The per-task "HTTP requests in progress" chart reads the apps' five-second log samples. Those counts exclude `/healthz` and include only requests that reached an app. The dashboard's response time ends when the target starts sending headers; the load runner measures the full response. CloudWatch data and scaling decisions can lag the load test by a few minutes. The shared TCP connection chart includes idle connections and both services, so it is not an HTTP concurrency count.

To measure how much load the entire service handles after scaling, run this after deploying the updated images and dashboard:

```sh
bash scripts/capacity-sweep.sh nodejs
bash scripts/capacity-sweep.sh go
```

The script waits for four healthy targets, then tests 32, 64, 128, 256, and 512 concurrent client requests for three minutes each. It prints achieved requests per second, latency percentiles, HTTP statuses, and network errors. It stops at the first failed stage and reports the highest stage with zero failures. That result is a tested lower bound for this endpoint and client, not a fixed capacity limit. Client concurrency can exceed the number of requests in progress inside the apps because it includes network and load-balancer time. Run each service separately to avoid one service's load affecting the other.

### Compare sudden and gradual load

The fixed-concurrency runner starts every worker immediately by default. Use `--ramp-up` to spread worker starts evenly over the specified number of seconds. `--duration` includes the ramp, so the second command below ramps for 120 seconds and then holds 4,000 workers for 100 seconds. Run from the repository root:

```sh
node_url=$(terraform -chdir=infra/ecs-fargate/services output -json service_urls | jq -er .nodejs)
mkdir -p loadtest/results
set -o pipefail
node scripts/load-test.js "$node_url/api/ping" --duration 100 --concurrency 4000 \
  | tee loadtest/results/nodejs-instant-1.log
node scripts/load-test.js "$node_url/api/ping" --duration 220 --ramp-up 120 --concurrency 4000 \
  | tee loadtest/results/nodejs-ramp-1.log
```

Before each run, record the healthy Node.js target count and the dashboard's latest ALB capacity utilization. Let the ALB and ECS return to a comparable baseline between runs, then repeat in reverse order:

```sh
node scripts/load-test.js "$node_url/api/ping" --duration 220 --ramp-up 120 --concurrency 4000 \
  | tee loadtest/results/nodejs-ramp-2.log
node scripts/load-test.js "$node_url/api/ping" --duration 100 --concurrency 4000 \
  | tee loadtest/results/nodejs-instant-2.log
```

Compare the **full-concurrency hold** of the ramped runs with the instant runs. The runner reports five-second failure causes and successful-request latency separately from all-attempt latency. Match those UTC timestamps to one-minute ALB capacity and connection graphs; a one-minute 100% capacity point cannot identify the exact second of a failure.

An instant run failing while a ramped run succeeds, with ALB capacity at 100% only for the instant run, supports a burst-capacity explanation. It does not prove that the ALB caused the failures: both runs use the same local load generator and network path. A second load generator in AWS would be needed to isolate that path. Do not treat completed requests per second as successful throughput when failures occur.

```sh
for service in "$node_service" "$go_service"; do
  aws application-autoscaling describe-scaling-activities --region "$region" \
    --service-namespace ecs --scalable-dimension ecs:service:DesiredCount \
    --resource-id "service/$cluster/$service" --max-items 10
done
```

Send one request per second to each service for up to 30 minutes while continuing to observe capacity. Check that Node.js returns to one healthy task and Go returns to two. The scale-in alarm and cooldown can take several minutes. If either service falls short of the load target, compare the achieved request rate with the dashboard and inspect ECS service events and target health.

```sh
node scripts/load-test.js "$node_url/api/ping" --duration 1800 --rate 1 &
node_recovery_pid=$!
node scripts/load-test.js "$go_url/api/ping" --duration 1800 --rate 1 &
go_recovery_pid=$!
wait "$node_recovery_pid"
wait "$go_recovery_pid"
```

## Roll out and roll back

Save the current image digest map before publishing a new release. Deploy one release at a time. For a Node.js release, first warm it to two healthy tasks, then apply `TF_VAR_node_rollout=true` with the current images. This raises its minimum to two and keeps at least one healthy task during the rolling update. Go already has two baseline tasks.

```sh
previous_images=$(terraform -chdir="$stack" output -json image_digests)
export TF_VAR_image_digests="$previous_images"
export TF_VAR_node_rollout=true
aws ecs update-service --region "$region" --cluster "$cluster" \
  --service "$node_service" --desired-count 2 >/dev/null
show_capacity
```

After the second Node.js target is healthy, apply the rollout setting with the current images. Then publish the new image and apply the updated digest map.

```sh
terraform -chdir="$stack" apply
show_capacity
```

```sh
release_tag="test-$(git rev-parse --short HEAD)-$(date -u +%Y%m%dT%H%M%SZ)"
new_image=$(bash scripts/publish-fargate-images.sh "$release_tag" nodejs)
candidate_images=$(jq -cn --argjson previous "$previous_images" \
  --argjson update "$new_image" '$previous + $update')
export TF_VAR_image_digests="$candidate_images"
terraform -chdir="$stack" apply
```

Check the primary deployment state and the image on its task definition. Wait for `COMPLETED`, the expected digest, and at least two healthy Node.js targets before restoring the baseline.

```sh
aws ecs describe-services --region "$region" --cluster "$cluster" \
  --services "$node_service" \
  --query "services[0].deployments[?status=='PRIMARY'].{State:rolloutState,Definition:taskDefinition}"

definition=$(aws ecs describe-services --region "$region" --cluster "$cluster" \
  --services "$node_service" --query 'services[0].taskDefinition' --output text)
aws ecs describe-task-definition --region "$region" --task-definition "$definition" \
  --query 'taskDefinition.containerDefinitions[0].image' --output text
jq -r .nodejs <<< "$candidate_images"
healthy_targets "$node_target"
```

After verifying the rollout, set `TF_VAR_node_rollout=false` and apply again. The autoscaler returns toward one task when traffic is low. At the one-task baseline, a task failure or retirement can interrupt Node.js until its replacement is healthy.

For a Go-only release, publish with `go`, merge the returned digest into the current map, and apply with the Node.js baseline setting. Verify the Go deployment, image digest, and healthy target count in the same way.

ECS automatically attempts to roll back a failed release to the last completed deployment. If that happens, wait for the prior digest to be active and healthy, then reapply the saved `previous_images` map to reconcile Terraform. Keep Node.js warmed during recovery. For an intentional rollback, apply that same map using the normal release procedure.

## Teardown

Stop the load generators and save the results you want to keep. With the same profile, region, account, and image digests, review and apply each destroy plan in order.

```sh
terraform -chdir=infra/ecs-fargate/services plan -destroy -out=destroy.tfplan
terraform -chdir=infra/ecs-fargate/services apply destroy.tfplan
terraform -chdir=infra/ecs-fargate/registry plan -destroy -out=destroy.tfplan
terraform -chdir=infra/ecs-fargate/registry apply destroy.tfplan
```

Registry teardown deletes both dedicated repositories and their images. Keep the state files if cleanup fails, resolve the reported error, and generate a fresh destroy plan. After teardown, check that `terraform state list` returns no resources in either root.
