#!/usr/bin/env bash
set -euo pipefail

if (( $# != 1 )) || [[ $1 != nodejs && $1 != go ]]; then
  echo 'Usage: bash scripts/capacity-sweep.sh <nodejs|go>' >&2
  exit 2
fi

service=$1
repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
stack="$repo_root/infra/ecs-fargate/services"
service_urls=$(terraform -chdir="$stack" output -json service_urls)
target_groups=$(terraform -chdir="$stack" output -json target_group_arns)
base_url=$(jq -er --arg service "$service" '.[$service]' <<< "$service_urls")
target_group=$(jq -er --arg service "$service" '.[$service]' <<< "$target_groups")

IFS=: read -r _ _ _ region target_account _ <<< "$target_group"
caller_account=$(aws sts get-caller-identity --region "$region" --query Account --output text)
if [[ $caller_account != "$target_account" ]]; then
  echo 'Your AWS credentials do not match the deployed target group account.' >&2
  exit 1
fi

health_url="$base_url/healthz"
test_url="$base_url/api/ping"
curl -fsS "$health_url" >/dev/null

healthy_targets() {
  aws elbv2 describe-target-health --region "$region" --target-group-arn "$target_group" \
    --query 'length(TargetHealthDescriptions[?TargetHealth.State==`healthy`])' --output text
}

echo "Warming $service until four targets are healthy."
for (( round = 1; round <= 10; round++ )); do
  healthy=$(healthy_targets)
  if (( healthy >= 4 )); then break; fi
  printf 'Warm-up minute %s: %s healthy targets\n' "$round" "$healthy"
  node "$repo_root/scripts/load-test.js" "$test_url" --duration 60 --rate 200 --concurrency 200
done

healthy=$(healthy_targets)
if (( healthy < 4 )); then
  printf 'Only %s targets became healthy after ten minutes. Check ECS service events and target health.\n' "$healthy" >&2
  exit 1
fi

echo "Testing $service through the load balancer with four healthy targets."
highest_passed=0
for concurrency in 32 64 128 256 512; do
  healthy=$(healthy_targets)
  if (( healthy < 4 )); then
    printf 'Only %s targets are healthy before concurrency %s. Stopping without a capacity result.\n' \
      "$healthy" "$concurrency" >&2
    exit 1
  fi

  printf '\nTesting %s concurrent client requests for 180 seconds.\n' "$concurrency"
  if node "$repo_root/scripts/load-test.js" "$test_url" --duration 180 --concurrency "$concurrency"; then
    healthy=$(healthy_targets)
    if (( healthy < 4 )); then
      printf 'Only %s targets are healthy after concurrency %s. Stopping without a four-target capacity result.\n' \
        "$healthy" "$concurrency" >&2
      exit 1
    fi
    highest_passed=$concurrency
  else
    status=$?
    if (( status == 130 )); then exit "$status"; fi
    printf '\nConcurrency %s had failed requests. Highest zero-failure level: %s.\n' \
      "$concurrency" "$highest_passed"
    echo 'Check the HTTP status and network error counts above before attributing the limit to ECS.'
    exit 1
  fi
done

printf '\nAll stages passed. This service handled at least %s concurrent client requests with zero failures in this test.\n' \
  "$highest_passed"
echo 'The per-task in-flight graphs show how many of those requests reached the applications at the same time.'
