# Manual ECS Fargate lab

The lab runs two Node.js tasks behind a public HTTP load balancer. ECS scales from two to five desired tasks at a target of 600 requests per healthy task per minute. Each task uses 0.25 vCPU and 512 MiB of memory. During a rolling update, ECS keeps 100% of the desired count healthy and can temporarily run up to 150% of that count.

## Launch

Run from the repository root with Terraform 1.10+, AWS CLI v2, Docker with Buildx, and `curl`. Use an AWS profile with permissions to create the lab resources and read ECS deployment status. Keep both local Terraform state files through teardown.

```sh
# export AWS_PROFILE=your-lab-profile
export AWS_PAGER=''
export TF_VAR_aws_region="${TF_VAR_aws_region:-us-east-1}"
export TF_VAR_aws_account_id="${TF_VAR_aws_account_id:-837284256699}"
aws sts get-caller-identity --region "$TF_VAR_aws_region" --query Account --output text
```

Confirm the printed account matches `TF_VAR_aws_account_id`, then create the registry.

```sh
registry=infra/ecs-cicd-lab/registry
services=infra/ecs-cicd-lab/services

terraform -chdir="$registry" init
terraform -chdir="$registry" plan -out=registry.tfplan
terraform -chdir="$registry" apply registry.tfplan
```

Publish the first image. Reuse this tag to retry the same release and choose a fresh tag when the image contents change.

```sh
export TF_VAR_release_tag="manual-$(date -u +%Y%m%dT%H%M%SZ)"
repository_url=$(terraform -chdir="$registry" output -raw repository_url)
image_digest=$(APP_AWS_REGION="$TF_VAR_aws_region" APP_AWS_ACCOUNT_ID="$TF_VAR_aws_account_id" \
  APP_ECR_REPOSITORY_URL="$repository_url" \
  APP_IMAGE_CONTEXT="$PWD/apps/ecs-cicd-lab" APP_IMAGE_TAG="$TF_VAR_release_tag" \
  bash scripts/publish-image.sh --digest-only)
export TF_VAR_image_digest="$image_digest"
```

Create the service after the publish command returns a `sha256:` digest.

```sh
terraform -chdir="$services" init
terraform -chdir="$services" plan -out=services.tfplan
terraform -chdir="$services" apply services.tfplan
```

## Verify the first launch

```sh
services=infra/ecs-cicd-lab/services
app_url=$(terraform -chdir="$services" output -raw app_url)
cluster=$(terraform -chdir="$services" output -raw cluster_name)
service=$(terraform -chdir="$services" output -raw service_name)
target_group=$(terraform -chdir="$services" output -raw target_group_arn)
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

Expect `{"status":"ok"}`, the release tag in `version`, two running tasks, two healthy targets, and scaling bounds of 2 and 5.

## Teardown

Select the same AWS profile, account, and region as for launch. Destroy the service before the registry so Terraform can still look up the image. Destroying the registry deletes the lab images.

```sh
registry=infra/ecs-cicd-lab/registry
services=infra/ecs-cicd-lab/services
export TF_VAR_image_digest="$(terraform -chdir="$services" output -raw image_digest)"
export TF_VAR_release_tag="$(terraform -chdir="$services" output -raw release_tag)"

terraform -chdir="$services" destroy
terraform -chdir="$registry" destroy
```
