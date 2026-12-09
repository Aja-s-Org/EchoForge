import type { VoiceJob } from './job-store';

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
