import type { JobStore, VoiceJob } from './job-store.js';

/**
 * `metadata.gpuFallback` for a GPU job that has no CPU fallback (#186): an
 * enhancement whose recording is longer than the CPU task accepts. When the
 * GPU slots are full it waits for one; when the GPU can't start a task in
 * time, the sweep fails it and releases its credits instead of rerouting it.
 */
export const GPU_ONLY_FALLBACK = { gpuOnly: true } as const;

/** Whether the job can only run on the GPU (see GPU_ONLY_FALLBACK). */
export function isGpuOnly(job: Pick<VoiceJob, 'metadata'>): boolean {
  const config = job.metadata?.['gpuFallback'];
  return (
    typeof config === 'object' &&
    config !== null &&
    !Array.isArray(config) &&
    (config as Record<string, unknown>)['gpuOnly'] === true
  );
}

/**
 * What `rerouteGpuJobToCpu` did:
 * - `rerouted`: the job is queued for the CPU.
 * - `not-rerouted`: the store declined, for example because the job is no
 *   longer queued.
 * - `unavailable`: the job has no `metadata.gpuFallback` object.
 * - `estimate-missing`: the fallback has no finite `estimatedTime`.
 */
export type GpuFallbackResult =
  | 'rerouted'
  | 'not-rerouted'
  | 'unavailable'
  | 'estimate-missing';

/**
 * Requeues a GPU job for the CPU with the estimate and part texts stored in
 * `metadata.gpuFallback`. `reason` is stored as given. The caller checks
 * `isGpuOnly` first and writes the log lines.
 */
export async function rerouteGpuJobToCpu(
  store: Pick<JobStore, 'rerouteQueuedJob'>,
  job: Pick<VoiceJob, 'id' | 'metadata'>,
  reason: string,
): Promise<GpuFallbackResult> {
  const config = job.metadata?.['gpuFallback'];
  if (typeof config !== 'object' || config === null || Array.isArray(config)) {
    return 'unavailable';
  }
  const fallback = config as Record<string, unknown>;
  const estimatedTime = fallback['estimatedTime'];
  if (typeof estimatedTime !== 'number' || !Number.isFinite(estimatedTime)) {
    return 'estimate-missing';
  }
  const partTexts = Array.isArray(fallback['partTexts'])
    ? fallback['partTexts'].filter((item): item is string => typeof item === 'string')
    : undefined;
  const rerouted = await store.rerouteQueuedJob({
    jobId: job.id,
    estimatedTime,
    ...(partTexts ? { partTexts } : {}),
    reason,
  });
  return rerouted ? 'rerouted' : 'not-rerouted';
}
