#!/usr/bin/env bash
# Build and push the GPU image for the Vertex AI endpoint (#52) in Cloud Build.
#
#   bash apps/voice-inference/scripts/build-gpu-image.sh <tag>
#
# Run from the repository root after `npx nx run voice-inference:build-chatterbox`.
# Only the files Dockerfile.gpu uses are uploaded. Tag every build with a
# version (for example the git short SHA), never `latest`: the Vertex model
# points at one exact image.
set -euo pipefail

TAG="${1:?usage: build-gpu-image.sh <tag>}"
PROJECT="${GCP_PROJECT_ID:-echoforge-494507}"
REGION="${GCP_REGION:-us-central1}"
IMAGE="${REGION}-docker.pkg.dev/${PROJECT}/echoforge-repo/voice-inference-gpu:${TAG}"

if ! ls dist/third_party/chatterbox/wheel/*.whl >/dev/null 2>&1; then
  echo "No chatterbox wheel; run: npx nx run voice-inference:build-chatterbox" >&2
  exit 1
fi

STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$STAGE/apps/voice-inference" "$STAGE/dist/third_party/chatterbox"
cp apps/voice-inference/Dockerfile.gpu apps/voice-inference/requirements.txt "$STAGE/apps/voice-inference/"
cp -r apps/voice-inference/src "$STAGE/apps/voice-inference/src"
cp -r docs "$STAGE/docs"
cp -r dist/third_party/chatterbox/wheel "$STAGE/dist/third_party/chatterbox/wheel"
find "$STAGE" -name __pycache__ -type d -prune -exec rm -rf {} +

cat > "$STAGE/cloudbuild.yaml" <<EOF
steps:
  - name: gcr.io/cloud-builders/docker
    env: ["DOCKER_BUILDKIT=1"]
    args: ["build", "-f", "apps/voice-inference/Dockerfile.gpu", "-t", "${IMAGE}", "."]
images: ["${IMAGE}"]
options:
  machineType: E2_HIGHCPU_8
timeout: 3600s
EOF

gcloud builds submit "$STAGE" --project "$PROJECT" --region "$REGION" --config "$STAGE/cloudbuild.yaml"
echo "Pushed ${IMAGE}"
