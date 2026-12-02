# Manual ECS Fargate lab

The lab runs two Node.js tasks behind a public HTTP load balancer. ECS scales from two to five desired tasks at a target of 600 requests per healthy task per minute. Each task uses 0.25 vCPU and 512 MiB of memory. During a rolling update, ECS keeps 100% of the desired count healthy and can temporarily run up to 150% of that count.

## Launch

Run from the repository root with Terraform 1.10+, AWS CLI v2, Docker with Buildx, and `curl`. Use an AWS profile with permissions to create the lab resources and read ECS deployment status. Keep the local Terraform state through teardown.

```sh
# export AWS_PROFILE=your-lab-profile
export AWS_PAGER=''
export TF_VAR_aws_region="${TF_VAR_aws_region:-us-east-1}"
export TF_VAR_aws_account_id="${TF_VAR_aws_account_id:-837284256699}"
aws sts get-caller-identity --region "$TF_VAR_aws_region" --query Account --output text
```

Confirm the printed account matches `TF_VAR_aws_account_id`, then initialize and apply the lab stack.

```sh
stack=infra/ecs-cicd-lab
terraform -chdir="$stack" init
terraform -chdir="$stack" apply
```

Apply creates the ECR repository, publishes the `linux/amd64` image, and deploys its verified digest to Fargate. The release tag comes from the app’s build inputs, so retrying with the same inputs reuses the same tag.

## Verify the first launch

```sh
stack=infra/ecs-cicd-lab
app_url=$(terraform -chdir="$stack" output -raw app_url)
release_tag=$(terraform -chdir="$stack" output -raw release_tag)
cluster=$(terraform -chdir="$stack" output -raw cluster_name)
service=$(terraform -chdir="$stack" output -raw service_name)
target_group=$(terraform -chdir="$stack" output -raw target_group_arn)
region=$(cut -d: -f4 <<< "$target_group")

curl -fsS -w '\n' "$app_url/healthz"
curl -fsS -w '\n' "$app_url/version"

aws ecs describe-services --region "$region" --cluster "$cluster" --services "$service" \
  --query 'services[0].{Desired:desiredCount,Running:runningCount,Pending:pendingCount}' --output table
aws elbv2 describe-target-health --region "$region" --target-group-arn "$target_group" \
  --query 'TargetHealthDescriptions[].{Target:Target.Id,State:TargetHealth.State}' --output table
aws application-autoscaling describe-scalable-targets --region "$region" --service-namespace ecs \
  --scalable-dimension ecs:service:DesiredCount --resource-ids "service/$cluster/$service" \
  --query 'ScalableTargets[0].{Min:MinCapacity,Max:MaxCapacity}' --output table
```

Expect `{"status":"ok"}`, a `version` matching `$release_tag`, two running tasks, two healthy targets, and scaling bounds of 2 and 5.

## Teardown

Select the same AWS profile, account, and region as for launch. Destroy also removes the lab’s ECR repository and its images.

```sh
terraform -chdir=infra/ecs-cicd-lab destroy
```
