#!/usr/bin/env bash
set -euo pipefail

if (( $# < 1 || $# > 2 )); then
  echo 'Usage: bash scripts/publish-fargate-images.sh <release-tag> [nodejs]' >&2
  exit 2
fi

release_tag=$1
if (( $# == 2 )) && [[ $2 != nodejs ]]; then
  echo 'Service must be nodejs.' >&2
  exit 2
fi

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
repositories=$(terraform -chdir="$repo_root/infra/ecs-fargate/registry" output -json repository_urls)
repository=$(jq -er '.nodejs | select(type == "string" and length > 0)' <<< "$repositories")
digest=$(APP_AWS_REGION="${TF_VAR_aws_region:-}" \
  APP_AWS_ACCOUNT_ID="${TF_VAR_aws_account_id:-}" \
  APP_ECR_REPOSITORY_URL="$repository" APP_IMAGE_TAG="$release_tag" \
  APP_IMAGE_CONTEXT="$repo_root/nodejs" \
  bash "$repo_root/scripts/publish-image.sh" --digest-only)
printf 'Published or verified %s:%s at %s\n' "$repository" "$release_tag" "$digest" >&2
jq -cn --arg digest "$digest" '{nodejs: $digest}'
