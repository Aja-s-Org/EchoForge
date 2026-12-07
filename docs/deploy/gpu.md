# GPU clones

::: warning Shelved
The Google Cloud deployment is shelved as of 2026-12-06, so this page's Google Cloud sections aren't maintained or tested, and may fall behind AWS: accounts, credits and the Chatterbox model will be AWS-only. AWS is the supported deploy target; see [AWS](/deploy/aws/).
:::

This page covers AWS ECS GPU clones first, then the shelved **Google Cloud Vertex AI** GPU path. For more on AWS, see [AWS › GPU on ECS](./aws/gpu).

## AWS: ECS GPU capacity

AWS runs the full worker task on an EC2 GPU rather than calling a prediction
endpoint. CPU remains on Fargate; the optional ECS capacity provider uses the
ECS-optimized AL2023 GPU AMI and an Auto Scaling group that starts at zero.
The GPU task uses bridge networking and the EC2 host's public egress, avoiding
a per-task ENI and NAT/interface endpoints. This keeps GCP's Vertex endpoint
and routing unchanged.

The feature is off by default. To enable it, set `voice_gpu_enabled = true` in
`infrastructure/aws/terraform.tfvars`, review the GPU quota for `aws_region`,
measure cold start and set `voice_gpu_scaleup_timeout_seconds`, then
plan/apply the AWS stack with the normal release workflow. Terraform rejects
GPU enablement until that timeout is set. The GPU image is already built and
pushed by `deploy-aws.yml`. The capacity provider tries
`g4dn.xlarge`, then `g6.xlarge`, then `g5.xlarge`; set `voice_gpu_max_instances`
to cap the number of instances. No GPU instance is launched until a GPU task is
requested.

The API routes a clone to GPU when its CPU estimate exceeds
`voice_gpu_threshold_seconds` (4,500 seconds, which no text of up to 5,000
characters reaches at Chatterbox's CPU rate, #158), or when
ECS reports a warm instance with an available GPU. The threshold and the
`voice_gpu_startup_seconds = 370` and `voice_gpu_seconds_per_char = 0.035`
defaults come from the `g4dn.xlarge` benchmark in
[Performance › AWS GPU estimates](/performance/#aws-gpu-estimates).

Fallback behavior:

- If all GPU slots are occupied, the job is rerouted to CPU instead of waiting.
- A `RunTask` failure immediately reroutes to CPU.
- A GPU task that remains pending or `RUNNING` without claiming the job past
  `voice_gpu_scaleup_timeout_seconds` is stopped by the one-minute sweep and
  rerouted to CPU. **This timeout has no default when GPU is enabled:** measure
  cold instance boot, image pull, model copy and worker claim, then set the
  Terraform variable before enabling GPU.
  The API offers this fallback only if the CPU route's length limit accepts the
  text; otherwise the job stays queued for GPU capacity. Atomic job claims
  prevent a CPU retry and a late GPU task from running the same job twice.
- A fallback records its reason, increments `gpuFallbackJobs` in admin metrics,
  and updates the job-status `estimatedTime`.

Set `voice_gpu_enabled = false` and apply to remove the GPU task/capacity
provider. The Fargate CPU path continues to run.

## Google Cloud (shelved): Vertex AI

A Vertex AI endpoint on one NVIDIA L4 can take the generation step of long clones. It is **off by default** (`voice_gpu_enabled = false`).

In us-central1, L4 capacity was the problem. Scale-up from zero took 232 seconds when it worked, and 4 of 6 deployment attempts failed with stockouts (results on #52). So splitting long clones across CPU tasks is the default; see [Performance › Long clones are split](/performance/#long-clones-are-split).

### How routing works

When it's on, a clone whose single-task CPU estimate is over `voice_gpu_threshold_seconds` goes to the GPU instead of being split. The Cloud Run job still claims the job, sends heartbeats, publishes events and enforces the deadline; only generation goes to the endpoint. While the endpoint scales up from zero, the job reports the `provisioning` stage.

The API estimates GPU clones with `VOICE_GPU_STARTUP_SECONDS` (600), `VOICE_GPU_SECONDS_PER_CHAR` (0.05), and runs at most `VOICE_GPU_MAX_CONCURRENT` (1) at once.

### Switch it on

1. Apply with `voice_gpu_enabled = true`. This creates the endpoint's service account and permissions.
2. Create the endpoint, which scales to zero on one L4, and note the predict URL it prints:

   ```bash
   bash infrastructure/gcp/scripts/vertex-gpu-endpoint.sh <image-tag>
   ```

3. Set `voice_gpu_predict_url` to that URL and apply again. This turns routing on.

### Switch it off

Set `voice_gpu_enabled = false` and apply. Undeploy the endpoint too if it shouldn't hold anything; at zero replicas it costs nothing.

Vertex endpoints and models aren't in Terraform, so a [teardown](./teardown) has to remove them by hand.
