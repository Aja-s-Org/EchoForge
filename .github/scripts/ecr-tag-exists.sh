#!/usr/bin/env bash
# Usage: ecr-tag-exists.sh <repository> <tag>
#
# Prints "true" if the tag is in the ECR repository and "false" if it isn't.
# Used by deploy-aws.yml (#143, #146). Only ImageNotFoundException means the tag
# is missing; any other error (AccessDenied, RepositoryNotFound and so on)
# exits non-zero, so the deploy fails instead of rebuilding. Throttling is
# retried a few times.
set -euo pipefail

if [ "$#" -ne 2 ] || [ -z "$1" ] || [ -z "$2" ]; then
  echo "usage: $0 <repository> <tag>" >&2
  exit 2
fi
repository="$1"
tag="$2"

for attempt in 1 2 3 4; do
  if err="$(aws ecr describe-images --repository-name "$repository" --image-ids imageTag="$tag" 2>&1 >/dev/null)"; then
    echo true
    exit 0
  fi
  case "$err" in
    *ImageNotFoundException*)
      echo false
      exit 0
      ;;
    *ThrottlingException* | *TooManyRequestsException* | *RequestLimitExceeded*)
      echo "Throttled checking $repository:$tag (attempt $attempt); retrying" >&2
      sleep $((attempt * 5))
      ;;
    *)
      echo "Could not check $repository:$tag in ECR: $err" >&2
      exit 1
      ;;
  esac
done
echo "Could not check $repository:$tag in ECR, still throttled: $err" >&2
exit 1
