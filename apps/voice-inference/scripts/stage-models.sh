#!/usr/bin/env bash
# Stage the pinned model files (models.json) into the models bucket.
#
#   MODEL_BUCKET=gs://BUCKET/models/v2 npx nx run voice-inference:stage-models
#   MODEL_BUCKET=s3://BUCKET/models/v2 npx nx run voice-inference:stage-models
#
# Needs write access to the bucket: Google Cloud application default credentials
# (`gcloud auth application-default login`) for gs://, or an AWS profile
# (`AWS_PROFILE`) for s3://. Downloads about 3.2 GB (Chatterbox) from
# Hugging Face into dist/models-staging; re-running skips files already there
# and files already in the bucket.
set -euo pipefail

if [ -z "${MODEL_BUCKET:-}" ]; then
  echo "Set MODEL_BUCKET to gs://BUCKET/PREFIX or s3://BUCKET/PREFIX (see 'terraform output' in infrastructure/gcp or infrastructure/aws)" >&2
  exit 1
fi

app_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
workspace_dir="$(cd "$app_dir/../.." && pwd)"
venv_dir="$workspace_dir/dist/tools/voice-inference-stage-venv"
python="${PYTHON:-python3}"

if [ ! -x "$venv_dir/bin/python" ]; then
  "$python" -m venv "$venv_dir"
  "$venv_dir/bin/python" -m pip install --quiet --upgrade pip
  "$venv_dir/bin/python" -m pip install --quiet "huggingface_hub>=0.25,<2" "google-cloud-storage>=2.18,<4" "boto3>=1.35,<2"
elif ! "$venv_dir/bin/python" -c "import boto3" 2>/dev/null; then
  "$venv_dir/bin/python" -m pip install --quiet "boto3>=1.35,<2"
fi

cd "$workspace_dir"
PYTHONPATH="$app_dir/src" "$venv_dir/bin/python" -m voice_inference.stage_models \
  --bucket "$MODEL_BUCKET" \
  --models "$app_dir/models.json" \
  --work-dir "$workspace_dir/dist/models-staging"
