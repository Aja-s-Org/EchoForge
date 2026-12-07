# AWS GPU on ECS

AWS GPU clones run the full voice-inference worker on an ECS EC2 GPU task. This is separate from the Vertex AI GPU path of the shelved Google Cloud deployment; see [GPU on Vertex AI](../gpu).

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

| Variable                            | Default                                     | Notes                                                                                                                          |
| ----------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `voice_gpu_enabled`                 | `false`                                     | Enables GPU resources/routing only when true.                                                                                  |
| `voice_gpu_threshold_seconds`       | `4500`                                      | CPU-estimate threshold above which a clone is routed to GPU: F5-TTS's cost break-even. Chatterbox texts don't reach it (#158). |
| `voice_gpu_instance_types`          | `["g4dn.xlarge", "g6.xlarge", "g5.xlarge"]` | Ordered on-demand fallback choices.                                                                                            |
| `voice_gpu_max_instances`           | `2`                                         | ASG max; account G/VT vCPU quota must allow it.                                                                                |
| `voice_gpu_scaleup_timeout_seconds` | none                                        | **Required when GPU is enabled.** Must be set from cold-start benchmark results (60-1800 seconds).                             |

Temporary benchmark settings in a tfvars file (for example `voice_gpu_threshold_seconds = 1`, a single `g4dn.xlarge`, or a temporary 1800-second scale-up timeout) are not documentation defaults. Do not copy them into normal deployment docs or treat them as recommended values.

## Routing and fallback

When GPU routing is enabled, a clone goes to GPU when its CPU estimate exceeds `voice_gpu_threshold_seconds`, or when a GPU instance is already warm, in which case startup time is not counted.

Fallback behaviour:

- **No GPU slot available / capacity full:** reroute to CPU when the CPU route can accept the text.
- **`RunTask` failure:** reroute to CPU immediately when CPU-eligible.
- **Pending or running but unclaimed past timeout:** the sweep stops the GPU task and reroutes CPU-eligible jobs after `voice_gpu_scaleup_timeout_seconds`.
- **CPU-ineligible long text:** keep queued for GPU capacity rather than routing to a CPU path that cannot complete within its limit.
- **At-most-once claim:** atomic job claims prevent late GPU and CPU fallback from running the same job twice.

Fallbacks are recorded with reason, counted in admin metrics (`gpuFallbackJobs`), and reflected in updated job estimates.

## Networking and cost shape

GPU tasks use bridge networking and the EC2 host's public egress. They do not get per-task ENIs/public IPs. This avoids NAT and extra interface endpoint cost, but means IMDS hardening on the host matters; the GPU launch template keeps the IMDSv2 hop limit at 1.

ECS managed scaling scales the ASG in after an idle period. The idle tail is about 24 minutes from the last clone to instance termination; see [Performance](/performance/#aws-gpu-estimates) for the measurements.

## Before enabling

1. Request G/VT vCPU quota in the target region.
2. Benchmark cold boot, image pull, model copy, and time to worker claim.
3. Set `voice_gpu_scaleup_timeout_seconds` from that measurement.
4. Apply Terraform with `voice_gpu_enabled = true`.
5. Run an end-to-end GPU clone and record measurements in [Performance](/performance/#aws-gpu-estimates).

Do not enable GPU in production docs/examples without the measured timeout.
