# GPU on Vertex AI

A Vertex AI endpoint on one NVIDIA L4 can take the generation step of long clones. It's kept in reserve and **off by default** (`voice_gpu_enabled = false`).

In us-central1, L4 capacity was the problem. Scale-up from zero took 232 seconds when it worked, and 4 of 6 deployment attempts failed with stockouts (results on #52). So splitting long clones across CPU tasks is the default; see [Performance › Long clones are split](/performance/#long-clones-are-split).

## How routing works

When it's on, a clone whose single-task CPU estimate is over `voice_gpu_threshold_seconds` goes to the GPU instead of being split. The Cloud Run job still claims the job, sends heartbeats, publishes events and enforces the deadline; only generation goes to the endpoint. While the endpoint scales up from zero, the job reports the `provisioning` stage.

The API estimates GPU clones with `VOICE_GPU_STARTUP_SECONDS` (600), `VOICE_GPU_SECONDS_PER_CHAR` (0.05) and `VOICE_GPU_TRANSCRIBE_SECONDS` (10), and runs at most `VOICE_GPU_MAX_CONCURRENT` (1) at once.

## Switch it on

1. Apply with `voice_gpu_enabled = true`. This creates the endpoint's service account and permissions.
2. Create the endpoint, which scales to zero on one L4, and note the predict URL it prints:

   ```bash
   bash infrastructure/gcp/scripts/vertex-gpu-endpoint.sh <image-tag>
   ```

3. Set `voice_gpu_predict_url` to that URL and apply again. This turns routing on.

## Switch it off

Set `voice_gpu_enabled = false` and apply. Undeploy the endpoint too if it shouldn't hold anything; at zero replicas it costs nothing.

Vertex endpoints and models aren't in Terraform, so a [teardown](./teardown) has to remove them by hand.
