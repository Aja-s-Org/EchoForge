#!/usr/bin/env bash
# Create or update the Vertex AI GPU endpoint for long clones (#52).
#
#   bash infrastructure/gcp/scripts/vertex-gpu-endpoint.sh <image-tag>
#
# Idempotent. It:
#   1. creates the dedicated endpoint `echoforge-voice-gpu` if it's missing
#      (scale to zero isn't available on shared public endpoints);
#   2. uploads the model `echoforge-voice-gpu-<tag>` if it's missing;
#   3. deploys it on one L4 with scale to zero, unless it's already deployed,
#      then undeploys and deletes older models;
#   4. prints the predict URL for `voice_gpu_predict_url` in terraform.tfvars.
#
# Scale to zero is Preview and the google provider (5.x) can't set it, so this
# uses the Vertex AI REST API, pinned to v1beta1. Run it after an apply with
# voice_gpu_enabled = true (which creates the endpoint's service account), and
# apply again with the printed URL to turn GPU routing on.
#
# Settings (environment, with defaults):
#   GCP_PROJECT_ID=echoforge-494507  GCP_REGION=us-central1
#   GPU_MACHINE_TYPE=g2-standard-4   GPU_MAX_REPLICAS=1
#   GPU_IDLE_SCALEDOWN_SECONDS=300   (Vertex minimum is 300)
set -euo pipefail

TAG="${1:?usage: vertex-gpu-endpoint.sh <image-tag>}"
PROJECT="${GCP_PROJECT_ID:-echoforge-494507}"
REGION="${GCP_REGION:-us-central1}"
MACHINE="${GPU_MACHINE_TYPE:-g2-standard-4}"
MAX_REPLICAS="${GPU_MAX_REPLICAS:-1}"
IDLE="${GPU_IDLE_SCALEDOWN_SECONDS:-300}"
ENDPOINT_NAME="echoforge-voice-gpu"
MODEL_NAME="${ENDPOINT_NAME}-${TAG}"
IMAGE="${REGION}-docker.pkg.dev/${PROJECT}/echoforge-repo/voice-inference-gpu:${TAG}"
SA="echoforge-voice-gpu-sa@${PROJECT}.iam.gserviceaccount.com"
API="https://${REGION}-aiplatform.googleapis.com/v1beta1"
PARENT="projects/${PROJECT}/locations/${REGION}"

here="$(cd "$(dirname "$0")/.." && pwd)"
tf_output() { terraform -chdir="$here" output -raw "$1"; }
SAMPLES_BUCKET="$(tf_output samples_bucket 2>/dev/null || true)"
MODEL_BUCKET="$(tf_output voice_inference_model_bucket)"
if [ -z "$SAMPLES_BUCKET" ]; then
  echo "Could not read the samples bucket from terraform output" >&2
  exit 1
fi

TOKEN="$(gcloud auth print-access-token)"
call() {
  curl -sS --fail-with-body -X "$1" -H "Authorization: Bearer ${TOKEN}" \
    -H "Content-Type: application/json" "$2" ${3:+-d "$3"}
}
json() { python3 -c "import json,sys; d=json.load(sys.stdin); $1"; }
wait_op() {
  local op="$1" result
  while :; do
    result="$(call GET "${API}/${op}")"
    if echo "$result" | json 'sys.exit(0 if d.get("done") else 1)'; then
      if echo "$result" | json 'sys.exit(1 if d.get("error") else 0)'; then return 0; fi
      echo "$result" | json 'print(d["error"])' >&2
      return 1
    fi
    sleep 15
  done
}

echo "== endpoint"
ENDPOINT_ID="$(call GET "${API}/${PARENT}/endpoints?filter=display_name=${ENDPOINT_NAME}" \
  | json 'print(next((e["name"].split("/")[-1] for e in d.get("endpoints", [])), ""))')"
if [ -z "$ENDPOINT_ID" ]; then
  op="$(call POST "${API}/${PARENT}/endpoints" "{
    \"displayName\": \"${ENDPOINT_NAME}\",
    \"dedicatedEndpointEnabled\": true,
    \"clientConnectionConfig\": {\"inferenceTimeout\": \"3600s\"}
  }" | json 'print(d["name"])')"
  wait_op "$op"
  ENDPOINT_ID="$(echo "$op" | sed -E 's#.*/endpoints/([0-9]+)/operations/.*#\1#')"
  echo "created endpoint ${ENDPOINT_ID}"
else
  echo "endpoint ${ENDPOINT_ID} exists"
fi

echo "== model ${MODEL_NAME}"
MODEL_ID="$(call GET "${API}/${PARENT}/models?filter=display_name=${MODEL_NAME}" \
  | json 'print(next((m["name"].split("/")[-1] for m in d.get("models", [])), ""))')"
if [ -z "$MODEL_ID" ]; then
  op="$(call POST "${API}/${PARENT}/models:upload" "{
    \"model\": {
      \"displayName\": \"${MODEL_NAME}\",
      \"containerSpec\": {
        \"imageUri\": \"${IMAGE}\",
        \"ports\": [{\"containerPort\": 8080}],
        \"healthRoute\": \"/health\",
        \"predictRoute\": \"/predict\",
        \"env\": [
          {\"name\": \"MODEL_BUCKET\", \"value\": \"${MODEL_BUCKET}\"},
          {\"name\": \"ECHOFORGE_SAMPLES_BUCKET\", \"value\": \"${SAMPLES_BUCKET}\"}
        ]
      }
    }
  }" | json 'print(d["name"])')"
  wait_op "$op"
  MODEL_ID="$(call GET "${API}/${PARENT}/models?filter=display_name=${MODEL_NAME}" \
    | json 'print(d["models"][0]["name"].split("/")[-1])')"
  echo "uploaded model ${MODEL_ID}"
else
  echo "model ${MODEL_ID} exists"
fi

echo "== deployment"
ENDPOINT="$(call GET "${API}/${PARENT}/endpoints/${ENDPOINT_ID}")"
DEPLOYED="$(echo "$ENDPOINT" | json '
for m in d.get("deployedModels", []):
    print(m["id"], m["model"].split("/")[-1])')"
if echo "$DEPLOYED" | awk '{print $2}' | grep -qx "$MODEL_ID"; then
  echo "model ${MODEL_ID} is already deployed"
else
  op="$(call POST "${API}/${PARENT}/endpoints/${ENDPOINT_ID}:deployModel" "{
    \"deployedModel\": {
      \"model\": \"${PARENT}/models/${MODEL_ID}\",
      \"displayName\": \"${MODEL_NAME}\",
      \"serviceAccount\": \"${SA}\",
      \"dedicatedResources\": {
        \"machineSpec\": {\"machineType\": \"${MACHINE}\", \"acceleratorType\": \"NVIDIA_L4\", \"acceleratorCount\": 1},
        \"minReplicaCount\": 0,
        \"maxReplicaCount\": ${MAX_REPLICAS},
        \"initialReplicaCount\": 1,
        \"scaleToZeroSpec\": {\"minScaleupPeriod\": \"${IDLE}s\", \"idleScaledownPeriod\": \"${IDLE}s\"}
      }
    },
    \"trafficSplit\": {\"0\": 100}
  }" | json 'print(d["name"])')"
  wait_op "$op"
  echo "deployed model ${MODEL_ID}"
  # The new model has all the traffic; remove the old ones.
  echo "$DEPLOYED" | while read -r deployed_id model_id; do
    [ -n "$deployed_id" ] || continue
    op="$(call POST "${API}/${PARENT}/endpoints/${ENDPOINT_ID}:undeployModel" \
      "{\"deployedModelId\": \"${deployed_id}\"}" | json 'print(d["name"])')"
    wait_op "$op"
    call DELETE "${API}/${PARENT}/models/${model_id}" >/dev/null || true
    echo "removed old model ${model_id}"
  done
fi

DNS="$(call GET "${API}/${PARENT}/endpoints/${ENDPOINT_ID}" | json 'print(d.get("dedicatedEndpointDns", ""))')"
echo
echo "voice_gpu_predict_url = \"https://${DNS}/v1/${PARENT}/endpoints/${ENDPOINT_ID}:predict\""
