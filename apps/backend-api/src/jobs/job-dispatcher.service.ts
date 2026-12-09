import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  DEFAULT_JOB_LEASE_MS,
  DEFAULT_VOICE_GPU_MAX_CONCURRENT,
  DEFAULT_VOICE_JOB_MAX_CONCURRENT,
  JobStore,
  VoiceJob,
  jobTaskCount,
} from './job-store';
import { isGpuOnly } from './gpu-fallback';
import { JOB_STORE } from './job-store.factory';
import { VOICE_JOB_LAUNCHER, VoiceJobLauncher } from './job-launcher';

export type DispatchResult =
  | 'dispatched'
  | 'already-active'
  | 'at-cap'
  | 'not-found'
  | 'launch-failed';

@Injectable()
export class JobDispatcherService {
  private readonly logger = new Logger(JobDispatcherService.name);

  constructor(
    @Inject(JOB_STORE) private readonly store: JobStore,
    @Inject(VOICE_JOB_LAUNCHER) private readonly launcher: VoiceJobLauncher
  ) {}

  async dispatch(jobId: string): Promise<DispatchResult> {
    const now = new Date();
    const reservation = await this.store.reserveDispatch({
      jobId,
      maxConcurrent: this.maxConcurrent,
      maxConcurrentGpu: this.maxConcurrentGpu,
      leaseUntil: new Date(now.getTime() + this.leaseMs),
      now,
    });

    if (reservation.outcome !== 'reserved') {
      if (
        reservation.outcome === 'at-cap' &&
        reservation.job?.backend === 'gpu' &&
        this.supportsGpuCpuFallback &&
        (await this.fallbackGpuJob(reservation.job, 'GPU slots are full'))
      ) {
        return this.dispatch(jobId);
      }
      return reservation.outcome;
    }

    try {
      const taskCount = reservation.job ? jobTaskCount(reservation.job) : 1;
      await this.launcher.launch(jobId, {
        ...(taskCount > 1 ? { taskCount } : {}),
        backend: reservation.job?.backend ?? 'cpu',
      });
      return 'dispatched';
    } catch (error) {
      this.logger.error(`Voice job launch failed for ${jobId}: ${errorMessage(error)}`);
      try {
        await this.store.releaseDispatch(jobId);
      } catch (releaseError) {
        this.logger.error(`Could not release dispatch for ${jobId}: ${errorMessage(releaseError)}`);
      }
      if (reservation.job?.backend === 'gpu' && this.supportsGpuCpuFallback) {
        const job = await this.store.get(jobId);
        if (
          job &&
          (await this.fallbackGpuJob(job, `GPU launch failed: ${errorMessage(error)}`))
        ) {
          return this.dispatch(jobId);
        }
      }
      return 'launch-failed';
    }
  }

  private get supportsGpuCpuFallback(): boolean {
    // The fallback is for the AWS ECS capacity-provider worker only.
    return this.launcher.gpuTaskState !== undefined;
  }

  private async fallbackGpuJob(job: VoiceJob, reason: string): Promise<boolean> {
    // A GPU-only enhancement (#186) has no CPU fallback: it waits for a GPU
    // slot, and the sweep fails it if the GPU can't start a task in time.
    if (isGpuOnly(job)) return false;
    const config = job.metadata?.['gpuFallback'];
    if (
      typeof config !== 'object' ||
      config === null ||
      Array.isArray(config)
    ) {
      this.logger.error(`GPU fallback is unavailable for job ${job.id}`);
      return false;
    }
    const fallback = config as Record<string, unknown>;
    const estimatedTime = fallback['estimatedTime'];
    if (typeof estimatedTime !== 'number' || !Number.isFinite(estimatedTime)) {
      this.logger.error(`GPU fallback estimate is missing for job ${job.id}`);
      return false;
    }
    const partTexts = Array.isArray(fallback['partTexts'])
      ? fallback['partTexts'].filter((item): item is string => typeof item === 'string')
      : undefined;
    const rerouted = await this.store.rerouteQueuedJob({
      jobId: job.id,
      estimatedTime,
      ...(partTexts ? { partTexts } : {}),
      reason,
    });
    if (rerouted) {
      this.logger.warn(`Falling back GPU job ${job.id} to CPU: ${reason}`);
    }
    return rerouted;
  }

  get maxConcurrent(): number {
    const value = Number(process.env['VOICE_JOB_MAX_CONCURRENT']);
    return Number.isInteger(value) && value > 0
      ? value
      : DEFAULT_VOICE_JOB_MAX_CONCURRENT;
  }

  get maxConcurrentGpu(): number {
    const value = Number(process.env['VOICE_GPU_MAX_CONCURRENT']);
    return Number.isInteger(value) && value > 0
      ? value
      : DEFAULT_VOICE_GPU_MAX_CONCURRENT;
  }

  private get leaseMs(): number {
    const value = Number(process.env['VOICE_JOB_LEASE_MS']);
    const configured = Number.isFinite(value) && value > 0 ? value : DEFAULT_JOB_LEASE_MS;
    const gpuScaleup = Number(process.env['VOICE_GPU_SCALEUP_TIMEOUT_SECONDS']);
    const gpuLease =
      Number.isFinite(gpuScaleup) && gpuScaleup > 0
        ? gpuScaleup * 1000
        : DEFAULT_JOB_LEASE_MS;
    return Math.max(configured, gpuLease);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
