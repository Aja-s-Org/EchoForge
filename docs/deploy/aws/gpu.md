# AWS GPU on ECS

AWS GPU clones run the full voice-inference worker on an ECS EC2 GPU task. This is separate from the GCP Vertex AI GPU path, which remains supported; see [GPU on Vertex AI](../gpu).

## Default behaviour

GPU is **off by default** (`voice_gpu_enabled = false`). CPU clones continue to run on Fargate.

When enabled, Terraform creates:

- an ECS capacity provider backed by an EC2 Auto Scaling group;
- an ECS-optimized AL2023 GPU AMI launch configuration/template;
- a GPU task definition using the `voice-inference-gpu` image and `python -m voice_inference.worker`;
- CloudWatch/logging and IAM wiring needed by the GPU task.

The ASG starts at zero. No GPU instance runs until a GPU-routed task is launched.

## Terraform defaults and constraints

Use Terraform variable defaults unless you have measured a reason to change them:

| Variable | Default | Notes |
| --- | --- | --- |
| `voice_gpu_enabled` | `false` | Enables GPU resources/routing only when true. |
| `voice_gpu_threshold_seconds` | `2900` | CPU-estimate threshold above which a clone is routed to GPU. |
| `voice_gpu_instance_types` | `["g4dn.xlarge", "g6.xlarge", "g5.xlarge"]` | Ordered on-demand fallback choices. |
| `voice_gpu_max_instances` | `2` | ASG max; account G/VT vCPU quota must allow it. |
| `voice_gpu_scaleup_timeout_seconds` | none | **Required when GPU is enabled.** Must be set from cold-start benchmark results (60-1800 seconds). |

Temporary benchmark settings in a tfvars file (for example `voice_gpu_threshold_seconds = 1`, a single `g4dn.xlarge`, or a temporary 1800-second scale-up timeout) are not documentation defaults. Do not copy them into normal deployment docs or treat them as recommended values.

## Routing and fallback

When GPU routing is enabled, the API can route a clone to GPU when its CPU estimate exceeds `voice_gpu_threshold_seconds`, or when a warm GPU slot is available. The exact behavior is implemented in the API/launcher and should be validated against [Performance](/performance/) measurements before changing defaults.

Fallback behaviour:

- **No GPU slot available / capacity full:** reroute to CPU when the CPU route can accept the text.
- **`RunTask` failure:** reroute to CPU immediately when CPU-eligible.
- **Pending or running but unclaimed past timeout:** the sweep stops the GPU task and reroutes CPU-eligible jobs after `voice_gpu_scaleup_timeout_seconds`.
- **CPU-ineligible long text:** keep queued for GPU capacity rather than routing to a CPU path that cannot complete within its limit.
- **At-most-once claim:** atomic job claims prevent late GPU and CPU fallback from running the same job twice.

Fallbacks are recorded with reason, counted in admin metrics (`gpuFallbackJobs`), and reflected in updated job estimates.

## Networking and cost shape

GPU tasks use bridge networking and the EC2 host's public egress. They do not get per-task ENIs/public IPs. This avoids NAT and extra interface endpoint cost, but means IMDS hardening on the host matters; the GPU launch template keeps the IMDSv2 hop limit at 1.

ECS managed scaling scales the ASG in after an idle period. The 15-minute idle tail is a tunable cost setting, but measured figures belong in the benchmark/performance docs, not here.

## Before enabling

1. Request G/VT vCPU quota in the target region.
2. Benchmark cold boot, image pull, model copy, and time to worker claim.
3. Set `voice_gpu_scaleup_timeout_seconds` from that measurement.
4. Apply Terraform with `voice_gpu_enabled = true`.
5. Run an end-to-end GPU clone and record measurements in [Performance](/performance/#aws-gpu-estimates).

Do not enable GPU in production docs/examples without the measured timeout.
